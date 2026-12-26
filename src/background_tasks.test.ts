import { createClient } from "@libsql/client";
import type { ModelMessage } from "ai";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { createApprovalGate, type AgentTurn } from "./approvals";
import { createBackgroundTasks, type TaskAgent, type TaskProgress } from "./background_tasks";
import * as schema from "./db/schema";
import { hasReadOutsideContent } from "./outside_content";

const says = (text: string): AgentTurn => ({ text, responseMessages: [], approvalRequests: [] });
const asks = (text = ""): AgentTurn => ({
    text,
    responseMessages: [],
    approvalRequests: [{ approvalId: "call", toolCallId: "call", toolName: "sendMessageToFriend", input: {} }],
});

/** Resolves once the check passes. Tasks run on their own, so there is nothing to await. */
async function until(check: () => boolean | Promise<boolean>) {
    const deadline = Date.now() + 2_000;
    while (!await check()) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for a background task");
        await Bun.sleep(1);
    }
}

/** A database with a fake Telegram and agent, but real approvals. Each process stands for one start of the bot. */
async function setup(options: Partial<Parameters<typeof createBackgroundTasks>[0]> = {}) {
    const database = drizzle(createClient({ url: "file::memory:" }), { schema });
    await migrate(database, { migrationsFolder: "drizzle" });

    const clock = { now: new Date("2027-01-10T12:00:00Z") };
    const telegram = { down: false, sent: [] as string[], buttons: [] as string[] };
    const remembered: Array<{ title: string; report: string; outside: boolean }> = [];
    const calls: Array<{ messages: ModelMessage[]; signal: AbortSignal; reply: PromiseWithResolvers<AgentTurn> }> = [];
    /** Each run's `onActivity`, in the order the runs started. */
    const activities: Array<(activity: string) => void> = [];

    const createGate = (sendRequest: (request: { id: string }) => Promise<unknown>, signal: AbortSignal) => createApprovalGate({
        database,
        generate: (messages) => {
            const reply = Promise.withResolvers<AgentTurn>();
            calls.push({ messages, signal, reply });
            return reply.promise;
        },
        describe: async () => "Send to Bob",
        sendRequest,
        now: () => clock.now,
    });
    const agent: TaskAgent = {
        run: ({ messages, abortSignal, onPause, onActivity }) => {
            activities.push(onActivity);
            return createGate(async ({ id }) => {
                await onPause(id);
                telegram.buttons.push(id);
            }, abortSignal).run(messages);
        },
        remember: async (title, report, outside) => remembered.push({ title, report, outside }),
    };
    const createProcess = () => createBackgroundTasks({
        database,
        deliver: async (text) => {
            if (telegram.down) throw new Error("Telegram is down");
            telegram.sent.push(text);
        },
        now: () => clock.now,
        retryMs: 1,
        windDownMs: 5,
        ...options,
    });
    const start = async () => {
        const tasks = createProcess();
        await tasks.start(agent);
        return tasks;
    };
    const add = (tasks: ReturnType<typeof createProcess>, title = "Research", outside = false) =>
        tasks.add({ title, prompt: `Do ${title}`, outside });
    const stateOf = async (id: number) => {
        const [row] = await database.select().from(schema.backgroundTasks).where(eq(schema.backgroundTasks.id, id));
        return row?.state;
    };
    /** What `decideApproval` in `src/main_bot.ts` does with a tap. */
    async function tap(tasks: ReturnType<typeof createProcess>, approvalId: string, approved: boolean) {
        const task = await tasks.findByApproval(approvalId);
        const decision = await createGate(async () => {}, new AbortController().signal).decide(approvalId, approved);
        if (decision.status === "expired") await tasks.expire(task!);
        return decision.status === "resumed" && tasks.resume(task!.id, decision.messages);
    }
    return { database, clock, telegram, remembered, calls, activities, start, add, stateOf, tap };
}

describe("running", () => {
    test("starts without waiting for the result, then reports it once", async () => {
        const { telegram, remembered, calls, start, add, stateOf } = await setup();
        const { id } = await add(await start());
        await until(() => calls.length === 1);
        expect(JSON.stringify(calls[0]!.messages)).toContain("Do Research");
        expect(await stateOf(id)).toBe("running");

        calls[0]!.reply.resolve(says("Found it"));
        await until(() => remembered.length === 1);
        expect(telegram.sent).toEqual([`✅ Background task ${id} is done: Research\n\nFound it`]);
        expect(remembered[0]).toMatchObject({ title: "Research", outside: false });
        expect(await stateOf(id)).toBe("done");
    });

    test("runs only so many at once, in order, and limits how many can pile up", async () => {
        const { calls, start, add, stateOf } = await setup({ maxRunning: 2, maxPending: 3 });
        const tasks = await start();
        const results = await Promise.allSettled(["A", "B", "C", "D"].map((title) => add(tasks, title)));
        expect(results.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "rejected"]);

        await until(() => calls.length === 2);
        await Bun.sleep(10);
        expect(calls).toHaveLength(2);
        expect(await stateOf(3)).toBe("queued");

        calls[0]!.reply.resolve(says("Done"));
        await until(() => calls.length === 3);
        expect(JSON.stringify(calls[2]!.messages)).toContain("Do C");
    });

    test("reports a failure and moves on", async () => {
        const { telegram, calls, start, add, stateOf } = await setup({ maxRunning: 1 });
        const tasks = await start();
        const { id } = await add(tasks);
        await add(tasks, "Next");
        await until(() => calls.length === 1);
        calls[0]!.reply.reject(new Error("overloaded"));
        await until(() => calls.length === 2);
        expect(await stateOf(id)).toBe("failed");
        expect(telegram.sent).toEqual([expect.stringContaining("overloaded")]);
    });

    test("frees the slot after the timeout, even if the run hangs", async () => {
        const { telegram, calls, start, add, stateOf } = await setup({ maxRunning: 1, timeoutMs: 20 });
        const tasks = await start();
        const { id } = await add(tasks);
        await add(tasks, "Next");
        await until(() => calls.length === 2);
        expect(calls[0]!.signal.aborted).toBe(true);
        expect(await stateOf(id)).toBe("failed");
        expect(telegram.sent[0]).toContain("It was stopped after");
    });

    test("keeps track of text that someone else may have written", async () => {
        const { calls, remembered, start, add } = await setup();
        await add(await start(), "Research", true);
        await until(() => calls.length === 1);
        expect(hasReadOutsideContent(calls[0]!.messages)).toBe(true);
        calls[0]!.reply.resolve(says("Done"));
        await until(() => remembered.length === 1);
        expect(remembered[0]!.outside).toBe(true);
    });
});

describe("progress", () => {
    test("shows the unfinished tasks with what they are doing, and none once they end", async () => {
        const progress: TaskProgress[][] = [];
        const { calls, activities, start, add } = await setup({ maxRunning: 1, onProgress: (tasks) => progress.push(tasks) });
        const tasks = await start();
        expect(progress.at(-1)).toEqual([]);

        await add(tasks, "A");
        await add(tasks, "B");
        await until(() => calls.length === 1);
        activities[0]!("Searching the web…");
        expect(progress.at(-1)).toEqual([
            { id: 1, title: "A", state: "running", activity: "Searching the web…" },
            { id: 2, title: "B", state: "queued" },
        ]);

        calls[0]!.reply.resolve(says("Done"));
        await until(() => calls.length === 2);
        expect(progress.at(-1)).toEqual([{ id: 2, title: "B", state: "running" }]);
        calls[1]!.reply.resolve(says("Done"));
        await until(() => progress.at(-1)?.length === 0);
    });
});

describe("cancelling", () => {
    test("stops a running task and tells the owner what it had started", async () => {
        const { telegram, calls, start, add, stateOf } = await setup();
        const tasks = await start();
        const { id } = await add(tasks);
        await until(() => calls.length === 1);

        expect(await tasks.handleCancelCommand(String(id))).toContain("Cancelled");
        expect(calls[0]!.signal.aborted).toBe(true);
        calls[0]!.reply.resolve(says("⏹ Stopped. These had already started: runCode"));
        await until(() => telegram.sent.length === 1);
        expect(telegram.sent[0]).toContain("runCode");
        expect(await stateOf(id)).toBe("cancelled");
        expect(await tasks.cancel(id)).toBeUndefined();
    });

    test("never starts a queued task that was cancelled", async () => {
        const { calls, start, add } = await setup({ maxRunning: 1 });
        const tasks = await start();
        await add(tasks, "A");
        const second = await add(tasks, "B");
        await add(tasks, "C");
        await until(() => calls.length === 1);
        await tasks.cancel(second.id);
        calls[0]!.reply.resolve(says("Done"));
        await until(() => calls.length === 2);
        expect(JSON.stringify(calls[1]!.messages)).toContain("Do C");
    });

    test("withdraws the approval request of a waiting task", async () => {
        const { telegram, calls, start, add, tap } = await setup();
        const tasks = await start();
        const { id } = await add(tasks);
        await until(() => calls.length === 1);
        calls[0]!.reply.resolve(asks());
        await until(() => telegram.buttons.length === 1);

        await tasks.cancel(id);
        expect(await tap(tasks, telegram.buttons[0]!, true)).toBe(false);
        expect(calls).toHaveLength(1);
    });

    test("shows no buttons if the task was cancelled just before it paused", async () => {
        const { database, telegram, calls, start, add } = await setup();
        const tasks = await start();
        const { id } = await add(tasks);
        await until(() => calls.length === 1);
        await tasks.cancel(id);
        calls[0]!.reply.resolve(asks());
        await until(async () => (await database.select().from(schema.toolApprovals))[0]?.state === "denied");
        expect(telegram.buttons).toEqual([]);
    });
});

describe("approvals", () => {
    test("frees the slot while waiting and continues after the tap, also after a restart", async () => {
        const { telegram, calls, start, add, stateOf, tap } = await setup({ maxRunning: 1 });
        const before = await start();
        const { id } = await add(before);
        await add(before, "Other");
        await until(() => calls.length === 1);
        calls[0]!.reply.resolve(asks("Bob is free on Friday."));
        await until(() => calls.length === 2);
        expect(await stateOf(id)).toBe("waiting");
        expect(telegram.sent).toEqual([expect.stringContaining("Bob is free on Friday.")]);
        calls[1]!.reply.resolve(says("Done"));
        await until(async () => await stateOf(2) === "done");
        before.shutDown();

        const after = await start();
        expect(await stateOf(id)).toBe("waiting");
        expect(await tap(after, telegram.buttons[0]!, true)).toBe(true);
        await until(() => calls.length === 3);
        expect(calls[2]!.messages.at(-1)).toMatchObject({ role: "tool", content: [{ approvalId: "call", approved: true }] });
        calls[2]!.reply.resolve(says("Sent"));
        await until(async () => await stateOf(id) === "done");
        expect(await tap(after, telegram.buttons[0]!, true)).toBe(false);
    });

    test("fails a task whose request was never answered", async () => {
        const { telegram, clock, calls, start, add, tap } = await setup();
        const tasks = await start();
        await add(tasks);
        await until(() => calls.length === 1);
        calls[0]!.reply.resolve(asks());
        await until(() => telegram.buttons.length === 1);

        clock.now = new Date("2027-01-11T12:00:01Z");
        expect(await tasks.list()).toMatchObject([{ state: "failed" }]);
        expect(telegram.sent).toEqual([expect.stringContaining("expired")]);
        expect(await tap(tasks, telegram.buttons[0]!, true)).toBe(false);
    });
});

describe("restarting", () => {
    test("runs what never started, but only reports what did", async () => {
        const { telegram, calls, start, add, stateOf } = await setup({ maxRunning: 1 });
        const before = await start();
        await add(before, "Started");
        await add(before, "Queued");
        await until(() => calls.length === 1);
        before.shutDown();
        calls[0]!.reply.resolve(says("Too late"));

        await start();
        await until(async () => calls.length === 2 && telegram.sent.length === 1);
        expect(telegram.sent[0]).toContain("cut off by a restart: Started");
        expect(await stateOf(1)).toBe("interrupted");
        expect(JSON.stringify(calls[1]!.messages)).toContain("Do Queued");
    });

    test("never repeats an approved action that a restart cut off", async () => {
        const { telegram, calls, start, add, stateOf, tap } = await setup({ maxRunning: 1 });
        const before = await start();
        await add(before, "Paused");
        await until(() => calls.length === 1);
        calls[0]!.reply.resolve(asks());
        await until(() => telegram.buttons.length === 1);
        await add(before, "Busy");
        await until(() => calls.length === 2);
        // Approved, but the only slot is taken.
        expect(await tap(before, telegram.buttons[0]!, true)).toBe(true);
        before.shutDown();

        await start();
        await until(async () => await stateOf(1) === "interrupted" && await stateOf(2) === "interrupted");
        expect(calls).toHaveLength(2);
    });

    test("sends a result that could not be sent before", async () => {
        const { telegram, calls, start, add, stateOf } = await setup();
        const before = await start();
        const { id } = await add(before);
        await until(() => calls.length === 1);
        telegram.down = true;
        calls[0]!.reply.resolve(says("Found it"));
        await until(async () => await stateOf(id) === "done");
        before.shutDown();

        telegram.down = false;
        await start();
        await until(() => telegram.sent.length === 1);
        expect(telegram.sent[0]).toContain("Found it");
        expect(calls).toHaveLength(1);
    });
});
