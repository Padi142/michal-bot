import { createClient } from "@libsql/client";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import * as schema from "./db/schema";
import { PermanentError } from "./errors";
import { createScheduler, type RunAutomation } from "./scheduler";
import { parseSchedule } from "./time_utils";

/** A database with a fake clock, Telegram and agent. Each scheduler stands for one process. */
async function setup(startAt: string) {
    const database = drizzle(createClient({ url: "file::memory:" }), { schema });
    await migrate(database, { migrationsFolder: "drizzle" });

    const clock = { now: new Date(startAt) };
    const timers = new Set<{ at: Date; run: () => Promise<void> }>();
    const telegram = { down: false, sent: [] as string[], historyIds: new Array<number | undefined>() };
    const agent = { reply: async () => "Result", runs: [] as string[] };

    const send = async (text: string) => {
        if (telegram.down) throw new Error("Telegram is down");
        telegram.sent.push(text);
    };
    const createProcess = () => createScheduler({
        database,
        sendText: send,
        sendReply: async (text, historyId) => {
            await send(text);
            telegram.historyIds.push(historyId);
        },
        ownerChatId: () => 42,
        now: () => clock.now,
        setTimer: (at, run) => {
            const timer = { at, run };
            timers.add(timer);
            return { stop: () => timers.delete(timer) };
        },
    });

    const runAutomation: RunAutomation = async (prepare) => {
        const automation = await prepare();
        if (!automation) return;
        agent.runs.push(clock.now.toISOString());
        return { text: await agent.reply(), historyId: 123 };
    };

    /** Moves the clock forward and runs every timer on the way. */
    async function advanceTo(time: string) {
        const target = new Date(time);
        for (;;) {
            const [due] = [...timers].filter(({ at }) => at <= target).sort((a, b) => a.at.getTime() - b.at.getTime());
            if (!due) break;
            timers.delete(due);
            clock.now = new Date(Math.max(clock.now.getTime(), due.at.getTime()));
            await due.run();
        }
        clock.now = target;
    }

    const add = (scheduler: ReturnType<typeof createProcess>, message: string, schedule: string) =>
        scheduler.save({ kind: "prompt", message, ...parseSchedule(schedule, clock.now) });

    return { database, clock, telegram, agent, createProcess, runAutomation, advanceTo, add };
}

describe("scheduler", () => {
    test("keeps a daily run at the same Vienna time when the clocks change", async () => {
        const { agent, createProcess, runAutomation, advanceTo, add } = await setup("2027-03-26T12:00:00Z");
        const scheduler = createProcess();
        await scheduler.start(runAutomation);
        await add(scheduler, "Check the weather", "0 8 * * *");

        await advanceTo("2027-03-28T12:00:00Z");
        expect(agent.runs).toEqual(["2027-03-27T07:00:00.000Z", "2027-03-28T06:00:00.000Z"]);
    });

    test("catches up once on whatever came due while the bot was down", async () => {
        const { database, telegram, agent, createProcess, runAutomation, advanceTo, add } = await setup("2027-01-10T12:00:00Z");
        // Only the columns that reminders had before automations existed.
        await database.$client.execute(
            "INSERT INTO scheduled_messages (chatId, message, scheduledFor) VALUES (42, 'Buy cheese', '2027-01-11T09:00:00.000Z')",
        );
        const before = createProcess();
        await before.start(runAutomation);
        await add(before, "Daily", "0 8 * * *");
        await add(before, "Once", "2027-01-12T10:00:00");
        before.stop();

        await advanceTo("2027-01-15T12:00:00Z");
        const after = createProcess();
        await after.start(runAutomation);
        await advanceTo("2027-01-15T12:01:00Z");
        expect(telegram.sent.sort()).toEqual(["Result", "Result", "⏰ Reminder: Buy cheese"]);
        expect(await after.list()).toMatchObject([{ message: "Daily", scheduledFor: "2027-01-16T07:00:00.000Z" }]);
        expect(agent.runs).toHaveLength(2);
    });

    test("keeps a result that could not be sent, without running the agent again", async () => {
        const { telegram, agent, createProcess, runAutomation, advanceTo, add } = await setup("2027-01-10T12:00:00Z");
        const before = createProcess();
        await before.start(runAutomation);
        await add(before, "Once", "in 1 hour");
        telegram.down = true;
        await advanceTo("2027-01-10T13:05:00Z");
        before.stop();

        telegram.down = false;
        await createProcess().start(runAutomation);
        await advanceTo("2027-01-10T13:10:00Z");
        expect(telegram.sent).toEqual(["Result"]);
        expect(telegram.historyIds).toEqual([123]);
        expect(agent.runs).toHaveLength(1);
    });

    test("pauses an automation that keeps failing, says so once, and resumes it when saved", async () => {
        const { telegram, agent, createProcess, runAutomation, advanceTo, add } = await setup("2027-01-10T12:00:00Z");
        const scheduler = createProcess();
        await scheduler.start(runAutomation);
        const { id } = await add(scheduler, "Daily", "0 8 * * *");
        agent.reply = async () => { throw new Error("No credit left"); };

        await advanceTo("2027-01-13T12:00:00Z");
        expect(agent.runs).toEqual([
            "2027-01-11T07:00:00.000Z",
            "2027-01-11T07:01:00.000Z",
            "2027-01-11T07:06:00.000Z",
            "2027-01-11T07:36:00.000Z",
        ]);
        expect(telegram.sent).toEqual([expect.stringContaining("No credit left")]);
        expect(await scheduler.list()).toMatchObject([{ id, paused: true }]);

        agent.reply = async () => "Back";
        await scheduler.save({ kind: "prompt", message: "Daily", ...parseSchedule("0 8 * * *", new Date("2027-01-13T12:00:00Z")) }, id);
        await advanceTo("2027-01-14T12:00:00Z");
        expect(telegram.sent.at(-1)).toBe("Back");
    });

    test("doesn't retry what can't work yet, but says so and waits for the next regular run", async () => {
        const { telegram, agent, createProcess, runAutomation, advanceTo, add } = await setup("2027-01-10T12:00:00Z");
        const scheduler = createProcess();
        await scheduler.start(runAutomation);
        await add(scheduler, "Daily", "0 8 * * *");
        await add(scheduler, "Once", "2027-01-11T09:00:00");
        agent.reply = async () => { throw new PermanentError("Usage limit reached"); };

        await advanceTo("2027-01-11T12:00:00Z");
        expect(agent.runs).toEqual(["2027-01-11T07:00:00.000Z", "2027-01-11T08:00:00.000Z"]);
        expect(telegram.sent).toEqual([
            expect.stringMatching(/Daily\nUsage limit reached\nNext try: .*12 January 2027/),
            expect.stringMatching(/paused.*\n.*Usage limit reached/),
        ]);
        expect(await scheduler.list()).toMatchObject([{ message: "Daily", paused: false }, { message: "Once", paused: true }]);

        agent.reply = async () => "Back";
        await advanceTo("2027-01-12T12:00:00Z");
        expect(telegram.sent.at(-1)).toBe("Back");
        expect(await scheduler.list()).toMatchObject([{ failures: 0 }, { paused: true }]);
    });

    test("skips a run that was removed or changed while it waited for its turn", async () => {
        const { clock, agent, createProcess, runAutomation, advanceTo, add } = await setup("2027-01-10T12:00:00Z");
        const scheduler = createProcess();
        let chatTurn = async () => {};
        await scheduler.start(async (prepare) => {
            await chatTurn();
            return runAutomation(prepare);
        });
        const removed = await add(scheduler, "Removed", "in 1 hour");
        chatTurn = () => scheduler.remove(removed.id);
        await advanceTo("2027-01-10T14:00:00Z");

        const changed = await add(scheduler, "Changed", "in 1 hour");
        chatTurn = async () => {
            chatTurn = async () => {};
            await scheduler.save({ kind: "prompt", message: "Changed", ...parseSchedule("in 2 hours", clock.now) }, changed.id);
        };
        await advanceTo("2027-01-10T18:00:00Z");
        expect(agent.runs).toEqual(["2027-01-10T17:00:00.000Z"]);
        expect(await scheduler.list()).toEqual([]);
    });
});
