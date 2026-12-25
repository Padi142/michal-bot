import { createClient } from "@libsql/client";
import { isStepCount, streamText, tool, type ModelMessage } from "ai";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { TelegramError } from "gramio";
import { z } from "zod";
import { createApprovalGate } from "./approvals";
import * as schema from "./db/schema";
import { createLiveReplies, openSilently, streamTurn, type Draft, type OpenLiveReply } from "./streaming";

type ModelStream = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"];
type ModelPart = ModelStream extends ReadableStream<infer Part> ? Part : never;

const finish = (reason: "stop" | "tool-calls" | "interrupted" | "length"): ModelPart => ({
    type: "finish",
    finishReason: { unified: reason, raw: undefined },
    usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
});
const writes = (...deltas: string[]): ModelPart[] => [
    { type: "text-start", id: "1" },
    ...deltas.map((delta): ModelPart => ({ type: "text-delta", id: "1", delta })),
    { type: "text-end", id: "1" },
];
const calls = (toolName: string, input: object): ModelPart[] => [
    { type: "tool-call", toolCallId: `call-${toolName}`, toolName, input: JSON.stringify(input) },
    finish("tool-calls"),
];

const messages: ModelMessage[] = [{ role: "user", content: "Hi" }];

/** Runs the real SDK loop against scripted model streams. */
function setup(steps: ModelPart[][], save = async () => "saved") {
    const model = new MockLanguageModelV4({
        doStream: async () => ({ stream: convertArrayToReadableStream(steps.shift()!) }),
    });
    const saved: string[] = [];
    const run = (input: ModelMessage[], openLive?: OpenLiveReply, toolGraceMs?: number) =>
        streamTurn((hooks) => streamText({
            model,
            messages: input,
            tools: {
                save: tool({
                    inputSchema: z.object({ note: z.string() }),
                    execute: async ({ note }) => {
                        const result = await save();
                        saved.push(note);
                        return result;
                    },
                }),
                remove: tool({ inputSchema: z.object({ id: z.number() }), execute: async () => "removed" }),
                manageMcpServers: tool({ inputSchema: z.object({ token: z.string() }), execute: save }),
            },
            toolApproval: { remove: "user-approval" },
            stopWhen: isStepCount(5),
            ...hooks,
        }), openLive, toolGraceMs);
    return { model, run, saved };
}

describe("streamTurn", () => {
    test("shows progress without tool inputs and sends no draft after the turn", async () => {
        const drafts: Draft[] = [];
        const live = createLiveReplies({ sendDraft: async (_, draft) => drafts.push(draft), intervalMs: 5 });
        const { run } = setup(
            [[...writes("Saving."), ...calls("save", { note: "secret" })], [...writes("All ", "done."), finish("stop")]],
            async () => {
                await Bun.sleep(30);
                return "saved";
            },
        );

        expect(await run(messages, live.open)).toMatchObject({ text: "Saving.\n\nAll done.", approvalRequests: [] });
        expect(drafts).toContainEqual({ text: "Saving.", status: "Using save…" });
        expect(JSON.stringify(drafts)).not.toContain("secret");

        const sent = drafts.length;
        await Bun.sleep(20);
        expect(drafts).toHaveLength(sent);
    });

    test("returns the full reply when drafts fail, and respects Telegram's rate limit", async () => {
        let attempts = 0;
        const live = createLiveReplies({
            sendDraft: async () => {
                attempts += 1;
                throw new TelegramError({
                    ok: false,
                    error_code: 429,
                    description: "Too Many Requests",
                    parameters: { retry_after: 60 },
                }, "sendRichMessageDraft", { chat_id: 1, draft_id: 1, rich_message: {} });
            },
            intervalMs: 1,
        });
        const { run } = setup(
            [calls("save", { note: "a" }), [...writes("Done"), finish("stop")]],
            async () => {
                await Bun.sleep(20);
                return "saved";
            },
        );

        expect(await run(messages, live.open)).toMatchObject({ text: "Done" });
        expect(attempts).toBe(1);
    });

    test("rejects when a later step fails, although the SDK resolves with the earlier ones", async () => {
        const { run } = setup([
            calls("save", { note: "a" }),
            [{ type: "text-start", id: "1" }, { type: "text-delta", id: "1", delta: "Do" }, { type: "error", error: new Error("overloaded") }],
        ]);
        await expect(run(messages)).rejects.toThrow("overloaded");
    });

    test("rejects a reply whose connection dropped", async () => {
        const { run } = setup([[...writes("Half a sen"), finish("interrupted")]]);
        await expect(run(messages)).rejects.toThrow("cut off");
    });

    test("says when the model stopped before it was done", async () => {
        const { run } = setup([[...writes("Half a list"), finish("length")]]);
        expect((await run(messages)).text).toMatch(/^Half a list\n\n⚠️ .*incomplete/);
    });

    test("pauses for approval without any text and resumes", async () => {
        const database = drizzle(createClient({ url: "file::memory:" }), { schema });
        await migrate(database, { migrationsFolder: "drizzle" });
        const { run, model } = setup([calls("remove", { id: 7 }), [...writes("Removed it."), finish("stop")]]);
        const requests: string[] = [];
        const gate = createApprovalGate({
            database,
            generate: (input) => run(input),
            describe: async ({ toolName, input }) => `${toolName} ${JSON.stringify(input)}`,
            sendRequest: async ({ id }) => requests.push(id),
        });

        expect(await gate.run(messages)).toMatchObject({ status: "waiting", text: "", summary: 'remove {"id":7}' });
        const decision = await gate.decide(requests[0]!, true);
        if (decision.status !== "resumed") throw new Error(decision.status);
        expect(await decision.run()).toMatchObject({ status: "done", text: "Removed it." });
        expect(JSON.stringify(model.doStreamCalls.at(-1)?.prompt)).toContain('"removed"');
    });
});

describe("stopping", () => {
    test("lets a running tool finish, records it and never asks the model again", async () => {
        const started = Promise.withResolvers<void>();
        const live = createLiveReplies({ sendDraft: async () => {} });
        const { run, model, saved } = setup(
            [[...writes("On it:\n```\nlet a"), ...calls("save", { note: "buy `cheese`" })]],
            async () => {
                started.resolve();
                await Bun.sleep(20);
                return "saved";
            },
        );

        const turn = run(messages, live.open);
        await started.promise;
        expect(live.stop()).toBe(true);

        expect(await turn).toEqual({
            text: "On it:\n```\nlet a\n```\n\n⏹ Stopped. These had already started:\n"
                + "- save (done): `{\"note\":\"buy 'cheese'\"}`",
            responseMessages: [{
                role: "assistant",
                content: [{ type: "tool-call", toolCallId: "call-save", toolName: "save", input: { note: "buy `cheese`" } }],
            }],
            approvalRequests: [],
        });
        expect(saved).toEqual(["buy `cheese`"]);
        expect(model.doStreamCalls).toHaveLength(1);
        expect(live.stop()).toBe(false);
    });

    test("stops a run that nobody watches", async () => {
        const started = Promise.withResolvers<void>();
        const controller = new AbortController();
        const { run, model } = setup([calls("save", { note: "a" })], async () => {
            started.resolve();
            return "saved";
        });
        const turn = run(messages, openSilently(controller.signal));
        await started.promise;
        controller.abort();
        expect((await turn).text).toContain("save (done)");
        expect(model.doStreamCalls).toHaveLength(1);
    });

    test("doesn't repeat a key that a tool was given", async () => {
        const started = Promise.withResolvers<void>();
        const live = createLiveReplies({ sendDraft: async () => {} });
        const { run } = setup([calls("manageMcpServers", { token: "key-1234567890" })], async () => {
            started.resolve();
            return "saved";
        });
        const turn = run(messages, live.open);
        await started.promise;
        live.stop();
        expect((await turn).text).toContain("- manageMcpServers (done)");
        expect((await turn).text).not.toContain("key-1234567890");
    });

    test("doesn't wait forever for a tool that hangs", async () => {
        const started = Promise.withResolvers<void>();
        const live = createLiveReplies({ sendDraft: async () => {} });
        const { run } = setup([calls("save", { note: "a" })], () => {
            started.resolve();
            return new Promise<string>(() => {});
        });

        const turn = run(messages, live.open, 10);
        await started.promise;
        live.stop();
        expect((await turn).text).toContain("save (still running)");
    });

    test("only stops the reply whose button was tapped", async () => {
        const ids: number[] = [];
        const live = createLiveReplies({ sendDraft: async (id) => ids.push(id) });
        const [first, second] = [live.open(), live.open()];

        expect(live.stop(ids[1])).toBe(true);
        expect([first.signal.aborted, second.signal.aborted]).toEqual([false, true]);
        expect(live.stop(-1)).toBe(false);
        await Promise.all([first.close(), second.close()]);
    });
});
