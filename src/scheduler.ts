import { Cron } from "croner";
import { and, eq, ne } from "drizzle-orm";
import { collectBrief } from "./brief";
import type { Database } from "./db/client";
import { scheduledMessages } from "./db/schema";
import { PermanentError } from "./errors";
import { formatViennaTime, nextRuns } from "./time_utils";

const MINUTE_MS = 60_000;

/** The wait after each failed run in a row. Failing once more pauses the automation. */
const RETRY_DELAYS_MS = [1 * MINUTE_MS, 5 * MINUTE_MS, 30 * MINUTE_MS];

const AUTOMATION_INSTRUCTIONS =
    `This is a scheduled run of an automation I set up earlier. I am not in the chat right now. `
    + `Your final reply is sent to me, so do not send it with sendMessage as well. `
    + `If there is nothing useful to tell me, call nothingToReport instead of explaining that.`;

export interface OwnerReply {
    text: string;
    historyId?: number;
}

type ScheduledRow = typeof scheduledMessages.$inferSelect;

/** Which tools a run gets: an automation's, a follow-up's read-only ones, or none. */
export type AutomationKind = "automation" | "followUp" | "without tools";

/**
 * Runs the agent once every earlier turn is done, and returns the text to send, if there is any.
 * `prepare` is called when the turn comes, and returns nothing if there is no longer a reason to run.
 */
export type RunAutomation = (
    prepare: () => Promise<{ title: string; prompt: string; kind: AutomationKind } | undefined>,
) => Promise<OwnerReply | undefined>;

interface SchedulerOptions {
    database: Database;
    /** Sends text to the owner exactly as it is. Must throw if it was not delivered, like `sendReply`. */
    sendText(text: string): Promise<unknown>;
    /** Sends the assistant's own words, which can be formatted. */
    sendReply(text: string, historyId?: number): Promise<unknown>;
    ownerChatId(): number;
    now?: () => Date;
    /** Calls `run` at the given time, or right away if that has passed. */
    setTimer?: (at: Date, run: () => Promise<void>) => { stop(): void };
}

export type Scheduler = ReturnType<typeof createScheduler>;

const isPaused = ({ failures }: Pick<ScheduledRow, "failures">) => failures > RETRY_DELAYS_MS.length;

/**
 * Sends reminders and runs automations. A row's `scheduledFor` is always its next run, and only moves
 * on once a run is over. So whatever was missed or cut short while the bot was down is simply due on
 * startup, and any number of missed repeats comes down to one run.
 */
export function createScheduler({
    database,
    sendText,
    sendReply,
    ownerChatId,
    now = () => new Date(),
    setTimer = (at, run) => new Cron(at, { allowPast: true }, run),
}: SchedulerOptions) {
    const timers = new Map<number, { stop(): void }>();
    let runAutomation: RunAutomation | undefined;

    const inMs = (delay: number) => new Date(now().getTime() + delay);
    // Undelivered results are an internal detail, so neither the owner nor the model gets to see them.
    const pending = and(eq(scheduledMessages.sent, false), ne(scheduledMessages.kind, "result"));

    /** Replaces the row's timer. Sets none before `start` and after `stop`. */
    function wakeUp(id: number, at: Date, run: () => Promise<void>) {
        timers.get(id)?.stop();
        timers.delete(id);
        if (runAutomation) {
            timers.set(id, setTimer(at, () => {
                timers.delete(id);
                return run();
            }));
        }
    }

    function arm(row: ScheduledRow) {
        if (!row.sent && !isPaused(row)) {
            wakeUp(row.id, new Date(row.scheduledFor), () => fire(row));
        }
    }

    async function list() {
        const rows = await database.select().from(scheduledMessages).where(pending);
        return rows.map((row) => ({ ...row, paused: isPaused(row) }));
    }

    async function find(id: number) {
        const [row] = await database.select().from(scheduledMessages)
            .where(and(pending, eq(scheduledMessages.id, id)));
        return row;
    }

    /** Adds a row, or replaces the one with the given ID. That also resumes it if it was paused. */
    async function save(
        { kind, message, cron, nextRun, resultHistoryId }: Pick<ScheduledRow, "kind" | "message" | "cron">
            & { nextRun: Date; resultHistoryId?: ScheduledRow["resultHistoryId"] },
        id?: number,
    ) {
        const values = { kind, message, cron, resultHistoryId, scheduledFor: nextRun.toISOString(), failures: 0 };
        const [saved] = id === undefined
            ? await database.insert(scheduledMessages).values({ chatId: ownerChatId(), ...values }).returning()
            : await database.update(scheduledMessages).set(values).where(eq(scheduledMessages.id, id)).returning();
        if (!saved) {
            throw new Error(`Nothing is scheduled with the ID ${id}.`);
        }
        arm(saved);
        return saved;
    }

    async function remove(id: number) {
        await database.delete(scheduledMessages).where(eq(scheduledMessages.id, id));
        timers.get(id)?.stop();
        timers.delete(id);
    }

    /** Sends the result of an automation or a background task. If that fails, it's stored as a row of its own and retried like a reminder. */
    async function deliver(text: string, historyId?: number) {
        try {
            await sendReply(text, historyId);
        } catch (error) {
            console.error("Could not send a result; retrying in a minute:", error);
            await save({
                kind: "result", message: text, cron: null, nextRun: inMs(MINUTE_MS), resultHistoryId: historyId,
            });
        }
    }

    async function run(row: ScheduledRow) {
        if (row.kind === "reminder") {
            await sendText(`⏰ Reminder: ${row.message}`);
        } else if (row.kind === "result") {
            await sendReply(row.message, row.resultHistoryId ?? undefined);
        } else {
            const reply = await runAutomation?.(async () => {
                // It may have been changed or removed while it waited for its turn.
                const current = await find(row.id);
                if (current?.scheduledFor !== row.scheduledFor) {
                    return;
                }
                if (row.kind === "brief") {
                    const prompt = await collectBrief(database, now());
                    // It quotes stored text that anyone may have written, and it needs no tools to be written.
                    return prompt ? { title: row.message, prompt, kind: "without tools" } : undefined;
                }
                return { title: row.message, prompt: `${AUTOMATION_INSTRUCTIONS}\n\n${row.message}`, kind: "automation" };
            });
            if (reply?.text.trim()) {
                await deliver(reply.text, reply.historyId);
            }
        }
    }

    function findNextRun({ cron, scheduledFor }: ScheduledRow) {
        // A timer can fire a moment early, which must not make the same run come up again.
        const ranAt = new Date(Math.max(now().getTime(), Date.parse(scheduledFor)));
        return cron ? nextRuns(cron, 1, ranAt)[0] : undefined;
    }

    async function fire(row: ScheduledRow) {
        try {
            await run(row);
        } catch (error) {
            console.error(`Scheduled ${row.kind} id=${row.id} failed:`, error);
            if (row.kind === "reminder" || row.kind === "result") {
                return settle(row, { scheduledFor: inMs(MINUTE_MS).toISOString() });
            }

            const failures = row.failures + 1;
            const reason = error instanceof Error ? error.message : String(error);
            const isPermanent = error instanceof PermanentError;
            const delay = RETRY_DELAYS_MS[row.failures];
            if (delay && !isPermanent) {
                return settle(row, { failures, scheduledFor: inMs(delay).toISOString() });
            }

            // The owner may have fixed it by the next regular run, but not within minutes.
            const next = delay && findNextRun(row);
            if (next) {
                return settle(row, { failures, scheduledFor: next.toISOString() }, [
                    `This automation could not run: ${row.message}`,
                    reason,
                    `Next try: ${formatViennaTime(next)}`,
                ].join("\n"));
            }
            return settle(row, { failures: RETRY_DELAYS_MS.length + 1 }, [
                `I paused an automation after ${failures === 1 ? "a failed run" : `${failures} failed runs in a row`}.`,
                `Last error: ${reason}`,
                row.kind === "brief"
                    ? "Send /brief with a time to turn the morning brief back on."
                    : `Ask me to resume automation ${row.id} to turn it back on:\n${row.message}`,
            ].join("\n"));
        }

        const next = findNextRun(row);
        await settle(row, next ? { scheduledFor: next.toISOString(), failures: 0 } : { sent: true });
    }

    /** Records how a run ended and schedules the next one, unless the row was changed or removed meanwhile. */
    async function settle(
        row: ScheduledRow,
        changes: Partial<Pick<ScheduledRow, "scheduledFor" | "failures" | "sent">>,
        notice?: string,
    ) {
        try {
            const [saved] = await database.update(scheduledMessages)
                .set(changes)
                .where(and(eq(scheduledMessages.id, row.id), eq(scheduledMessages.scheduledFor, row.scheduledFor)))
                .returning();
            if (saved) {
                arm(saved);
                if (notice) {
                    await deliver(notice);
                }
            }
        } catch (error) {
            // Retries only the write, since the run itself must not happen twice.
            console.error(`Could not record a run of id=${row.id}; retrying in a minute:`, error);
            if (!timers.has(row.id)) {
                wakeUp(row.id, inMs(MINUTE_MS), () => settle(row, changes, notice));
            }
        }
    }

    /** Schedules everything pending. The agent comes in here because its tools depend on the scheduler. */
    async function start(run: RunAutomation) {
        runAutomation = run;
        const rows = await database.select().from(scheduledMessages).where(eq(scheduledMessages.sent, false));
        rows.forEach(arm);
        console.log(`Scheduler started with ${rows.length} pending item(s).`);
    }

    /** Clears all timers so that the process can exit. */
    function stop() {
        runAutomation = undefined;
        timers.forEach((timer) => timer.stop());
        timers.clear();
    }

    return { list, find, save, remove, deliver, start, stop };
}
