import { createClient } from "@libsql/client";
import type { ModelMessage } from "ai";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import type { InlineKeyboard } from "gramio";
import * as schema from "./db/schema";
import { createFollowUps, parseFollowUpCallback } from "./follow_ups";
import type { RunAutomation } from "./scheduler";

const toolOptions = { toolCallId: "call", messages: [] as ModelMessage[], context: {} };

/** A database with a fake clock, Telegram and agent. Each process stands for one start of the bot. */
async function setup() {
    const database = drizzle(createClient({ url: "file::memory:" }), { schema });
    await migrate(database, { migrationsFolder: "drizzle" });

    // 09:00 in Vienna, before the daily window opens.
    const clock = { now: new Date("2027-01-10T08:00:00Z") };
    const timers = new Set<{ at: Date; run: () => Promise<void> }>();
    const telegram = { notices: [] as string[], reports: [] as { text: string; keyboard?: InlineKeyboard }[] };
    const agent = { reply: async () => "", prompts: [] as string[] };

    const createProcess = () => createFollowUps({
        database,
        send: async (text, _historyId, keyboard) => {
            telegram.reports.push({ text, keyboard });
        },
        deliverLater: async (text) => {
            telegram.reports.push({ text });
        },
        notifyOwner: async (text) => telegram.notices.push(text),
        now: () => clock.now,
        random: () => 0.5,
        setTimer: (at, run) => {
            const timer = { at, run };
            timers.add(timer);
            return { stop: () => timers.delete(timer) };
        },
    });

    const runAutomation: RunAutomation = async (prepare) => {
        const run = await prepare();
        if (!run) return;
        expect(run.kind).toBe("followUp");
        agent.prompts.push(run.prompt);
        const text = await agent.reply();
        return text ? { text, historyId: 7 } : undefined;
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

    async function start() {
        const followUps = createProcess();
        await followUps.start(runAutomation);
        const note = (input: { topic: string; lookFor: string; until?: string }) =>
            followUps.tools.noteFollowUp.execute!(input, toolOptions);
        const list = async () => {
            const rows = await followUps.tools.manageFollowUps.execute!({ action: "list" }, toolOptions);
            return Array.isArray(rows) ? rows : [];
        };
        return { followUps, note, list };
    }

    /** The feedback buttons under a report, by vote. */
    const buttons = (keyboard: InlineKeyboard | undefined) => Object.fromEntries(
        (keyboard?.toJSON().inline_keyboard.flat() ?? []).flatMap((button) => {
            const parsed = "callback_data" in button && button.callback_data ? parseFollowUpCallback(button.callback_data) : undefined;
            return parsed ? [[parsed.vote, parsed.checkId]] : [];
        }),
    );

    return { database, clock, timers, telegram, agent, advanceTo, start, buttons };
}

const band = { topic: "Likes the band Khruangbin.", lookFor: "Concerts near Vienna." };

describe("follow-ups", () => {
    test("checks once a day in the window, stays silent when nothing is found, and then waits longer", async () => {
        const { telegram, agent, advanceTo, start } = await setup();
        const { note, list } = await start();
        await note(band);
        expect(telegram.notices).toEqual(["🔭 I'll keep an eye on: Likes the band Khruangbin."]);

        // Halfway through the 10:00–20:00 window: 15:00 in Vienna.
        await advanceTo("2027-01-10T13:59:00Z");
        expect(agent.prompts).toHaveLength(0);
        await advanceTo("2027-01-10T23:00:00Z");
        expect(agent.prompts).toEqual([expect.stringContaining("Likes the band Khruangbin.")]);
        expect(telegram.reports).toEqual([]);

        // One miss doubles the gap to 6 days.
        await advanceTo("2027-01-15T23:00:00Z");
        expect(agent.prompts).toHaveLength(1);
        await advanceTo("2027-01-16T23:00:00Z");
        expect(agent.prompts).toHaveLength(2);
        expect(await list()).toEqual([expect.objectContaining({ id: 1, nextCheckFrom: expect.stringContaining("28 January") })]);
    });

    test("sends a report with buttons, shows it to the next check, and slows down after a 👎", async () => {
        const { telegram, agent, advanceTo, start, buttons } = await setup();
        const { followUps, note, list } = await start();
        await note(band);
        agent.reply = async () => "Khruangbin play Vienna on 3 March: https://example.com";

        await advanceTo("2027-01-10T23:00:00Z");
        const [report] = telegram.reports;
        expect(report?.text).toBe("Khruangbin play Vienna on 3 March: https://example.com");
        const { down } = buttons(report?.keyboard);
        expect(down).toBe(1);

        expect(await followUps.giveFeedback(down!, "down")).toBe("👎 I'll check less often");
        // Only the first tap counts.
        expect(await followUps.giveFeedback(down!, "up")).toBeUndefined();
        // 3 days after a report, doubled by the 👎.
        expect(await list()).toEqual([expect.objectContaining({ nextCheckFrom: expect.stringContaining("16 January") })]);

        await advanceTo("2027-01-16T23:00:00Z");
        expect(agent.prompts[1]).toContain("Khruangbin play Vienna on 3 March");
    });

    test("stops after Stop following, and after the last date it matters", async () => {
        const { telegram, agent, advanceTo, start, buttons } = await setup();
        const { followUps, note, list } = await start();
        await note({ topic: "Going to Seoul.", lookFor: "Events during the trip.", until: "2027-01-09" });
        await note(band);
        agent.reply = async () => "Khruangbin play Vienna on 3 March.";

        await advanceTo("2027-01-10T23:00:00Z");
        expect(agent.prompts).toEqual([expect.stringContaining("Khruangbin")]);
        expect(await followUps.giveFeedback(buttons(telegram.reports[0]?.keyboard).stop!, "stop")).toBe("Stopped following this");

        await advanceTo("2027-03-01T23:00:00Z");
        expect(agent.prompts).toHaveLength(1);
        expect(await list()).toEqual([]);
    });

    test("/followups lists them, and /followups now checks one even before it is due", async () => {
        const { agent, start } = await setup();
        const { followUps, note } = await start();
        expect(await followUps.handleCommand("now")).toBe("There is nothing to follow up on yet.");
        await note(band);

        expect(await followUps.handleCommand("now")).toBe("I looked into this and found nothing worth telling: Likes the band Khruangbin.");
        agent.reply = async () => "Khruangbin play Vienna on 3 March.";
        expect(await followUps.handleCommand("now")).toBe("");
        expect(agent.prompts).toHaveLength(2);
        expect(await followUps.handleCommand(undefined)).toContain("• Likes the band Khruangbin.\n  Next check from");
    });

    test("a restart after the day's check waits until the next day", async () => {
        const { clock, timers, agent, advanceTo, start } = await setup();
        const first = await start();
        await first.note(band);
        await advanceTo("2027-01-10T16:00:00Z");
        expect(agent.prompts).toHaveLength(1);
        first.followUps.stop();

        await start();
        expect([...timers].map(({ at }) => at.toISOString())).toEqual(["2027-01-11T14:00:00.000Z"]);
        expect(clock.now.toISOString()).toBe("2027-01-10T16:00:00.000Z");
    });
});
