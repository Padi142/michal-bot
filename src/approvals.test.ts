import { createClient } from "@libsql/client";
import { generateText, isStepCount, tool, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { z } from "zod";
import { createApprovalGate, type AgentTurn } from "./approvals";
import * as schema from "./db/schema";
import { withImage } from "./media";

type ModelResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;

const usage: ModelResult["usage"] = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
};

const callsRemove = (id: number): ModelResult => ({
    content: [{ type: "tool-call", toolCallId: `call-${id}`, toolName: "remove", input: JSON.stringify({ id }) }],
    finishReason: { unified: "tool-calls", raw: undefined },
    usage,
    warnings: [],
});

const says = (text: string): ModelResult => ({
    content: [{ type: "text", text }],
    finishReason: { unified: "stop", raw: undefined },
    usage,
    warnings: [],
});

/** Runs the real SDK loop against scripted model replies and an in-memory database. */
async function setup(...replies: ModelResult[]) {
    const database = drizzle(createClient({ url: "file::memory:" }), { schema });
    await migrate(database, { migrationsFolder: "drizzle" });

    const removed: number[] = [];
    const requests: Array<{ id: string; summary: string }> = [];
    const clock = { now: new Date("2027-01-01T12:00:00Z") };
    const model = new MockLanguageModelV4({ doGenerate: async () => replies.shift()! });

    async function generate(messages: ModelMessage[]): Promise<AgentTurn> {
        const { text, responseMessages, content } = await generateText({
            model,
            messages,
            tools: {
                remove: tool({
                    inputSchema: z.object({ id: z.number() }),
                    execute: async ({ id }) => {
                        removed.push(id);
                        return { removed: id };
                    },
                }),
            },
            toolApproval: { remove: "user-approval" },
            stopWhen: isStepCount(5),
        });
        return {
            text,
            responseMessages,
            approvalRequests: content.flatMap((part) => part.type === "tool-approval-request"
                ? [{
                    approvalId: part.approvalId,
                    toolCallId: part.toolCall.toolCallId,
                    toolName: part.toolCall.toolName,
                    input: part.toolCall.input,
                }]
                : []),
        };
    }

    // Each gate stands for one process, so a second one simulates a restart.
    const createGate = () => createApprovalGate({
        database,
        generate,
        describe: async ({ toolName, input }) => `${toolName} ${JSON.stringify(input)}`,
        sendRequest: async (request) => requests.push(request),
        now: () => clock.now,
    });
    return { createGate, database, removed, requests, clock, model };
}

const messages: ModelMessage[] = [{ role: "user", content: "Remove 7" }];

describe("approval gate", () => {
    test("runs the tool only after approval, even across a restart", async () => {
        const { createGate, removed, requests } = await setup(callsRemove(7), says("Done"));

        expect(await createGate().run(messages)).toMatchObject({ status: "waiting" });
        expect(requests).toMatchObject([{ summary: 'remove {"id":7}' }]);
        expect(removed).toEqual([]);

        const decision = await createGate().decide(requests[0]!.id, true);
        if (decision.status !== "resumed") throw new Error(decision.status);
        expect(await decision.run()).toMatchObject({ status: "done", text: "Done" });
        expect(removed).toEqual([7]);
    });

    test("a form never approves another call along with it", async () => {
        const { database, requests, removed, model } = await setup();
        const answers: ModelMessage[][] = [];
        const twoCalls = ["form", "remove"].map((toolName) => ({ approvalId: toolName, toolCallId: toolName, toolName, input: {} }));
        const createFormGate = (turns: Array<typeof twoCalls>) => createApprovalGate({
            database,
            generate: async (sent) => {
                answers.push(sent);
                return { text: "", responseMessages: [], approvalRequests: turns.shift() ?? [] };
            },
            describe: async () => "",
            needsForm: ({ toolName }) => toolName === "form",
            sendRequest: async (request) => requests.push(request),
        });
        // Asked again on its own, it is fine.
        expect(await createFormGate([twoCalls, twoCalls.slice(0, 1)]).run(messages)).toMatchObject({ status: "waiting" });
        expect(requests).toHaveLength(1);
        expect(JSON.stringify(answers[1])).toContain("step of its own");
        expect(JSON.stringify(answers[1])).not.toContain('"approved":true');
        const rows = await database.select().from(schema.toolApprovals);
        expect(rows).toMatchObject([{ approvalIds: ["form"], secret: true }]);

        expect(createFormGate([twoCalls, twoCalls, twoCalls, twoCalls]).run(messages)).rejects.toThrow("kept asking");
        expect([removed, model.doGenerateCalls]).toEqual([[], []]);
    });

    test("still shows the model the photo after a restart", async () => {
        const photo = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64");
        const { createGate, removed, requests, model } = await setup(callsRemove(7), says("Done"));
        await createGate().run(withImage([{ role: "user", content: "Remove what's in the photo" }], photo));

        const decision = await createGate().decide(requests[0]!.id, true);
        if (decision.status !== "resumed") throw new Error(decision.status);
        expect(await decision.run()).toMatchObject({ status: "done", text: "Done" });
        expect(removed).toEqual([7]);

        const [before, after] = model.doGenerateCalls.map(({ prompt }) => prompt[0]);
        expect(before?.content).toMatchObject([
            { type: "text", text: "Remove what's in the photo" },
            { type: "file", mediaType: "image/jpeg", data: { type: "data", data: photo } },
        ]);
        expect(after).toEqual(before);
    });

    test("keeps the photo out of the error when a paused run can't be saved", async () => {
        const { createGate, database } = await setup(callsRemove(7));
        await database.run("DROP TABLE tool_approvals");

        const failed = createGate().run(withImage([{ role: "user", content: "Remove it" }], "cGhvdG8="));
        const error = await failed.catch((error: unknown) => error);
        expect(String(error)).toBe("Error: Could not save the approval request.");
        expect(Bun.inspect(error)).toContain("no such table");
        expect(Bun.inspect(error)).not.toContain("cGhvdG8=");
    });

    test("never runs a denied tool and tells the model", async () => {
        const { createGate, removed, requests, model } = await setup(callsRemove(7), says("Okay, I won't"));
        const gate = createGate();
        await gate.run(messages);

        const decision = await gate.decide(requests[0]!.id, false);
        if (decision.status !== "resumed") throw new Error(decision.status);
        expect(await decision.run()).toMatchObject({ status: "done", text: "Okay, I won't" });
        expect(removed).toEqual([]);
        expect(JSON.stringify(model.doGenerateCalls.at(-1)?.prompt)).toContain("The owner denied this action.");
    });

    test("counts only one of two simultaneous taps", async () => {
        const { createGate, requests } = await setup(callsRemove(7), says("Done"));
        const gate = createGate();
        await gate.run(messages);

        const id = requests[0]!.id;
        const outcomes = await Promise.all([gate.decide(id, true), gate.decide(id, false)]);
        expect(outcomes.map(({ status }) => status).sort()).toEqual(["already_decided", "resumed"]);
    });

    test("asks again when the resumed run needs another approval", async () => {
        const { createGate, removed, requests } = await setup(callsRemove(7), callsRemove(8), says("Done"));
        const gate = createGate();
        await gate.run([{ role: "user", content: "Scheduled task", providerOptions: { michal: { automation: true } } }]);

        for (const index of [0, 1]) {
            const decision = await gate.decide(requests[index]!.id, true);
            if (decision.status !== "resumed") throw new Error(decision.status);
            expect(decision.automation).toBe(true);
            await decision.run();
        }
        expect(removed).toEqual([7, 8]);
    });

    test("refuses an approval that is over a day old", async () => {
        const { createGate, requests, clock } = await setup(callsRemove(7));
        const gate = createGate();
        await gate.run(messages);

        clock.now = new Date("2027-01-02T12:00:01Z");
        expect(await gate.decide(requests[0]!.id, true)).toEqual({ status: "expired" });
        expect(await gate.decide(requests[0]!.id, true)).toEqual({ status: "already_decided" });
    });
});
