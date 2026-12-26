import { tool, type ModelMessage } from "ai";
import { and, asc, count, desc, DrizzleQueryError, eq, inArray, isNotNull, isNull, lt, ne, or } from "drizzle-orm";
import { z } from "zod";
import { APPROVAL_EXPIRY_MS, type RunResult } from "./approvals";
import type { Database } from "./db/client";
import { backgroundTasks, toolApprovals } from "./db/schema";
import { hasReadOutsideContent, OUTSIDE_REPLY, replyMayQuoteOutsideContent } from "./outside_content";
import { createQueue } from "./queue";
import { formatViennaTime } from "./time_utils";

const MINUTE_MS = 60_000;
const MAX_FINISHED_LISTED = 5;

const TASK_INSTRUCTIONS =
    `This is a background task I asked you to work on while I keep chatting with you. You can't see that chat and I can't answer questions here, `
    + `so make sensible assumptions and mention them. Your final reply is sent to me, so do not send it with sendMessage as well.`;

type TaskRow = typeof backgroundTasks.$inferSelect;
type TaskState = TaskRow["state"];

const UNFINISHED: TaskState[] = ["queued", "running", "waiting"];
const isUnfinished = (state: TaskState): state is TaskProgress["state"] => UNFINISHED.includes(state);

/** What the owner sees of an unfinished task while it is going on. */
export interface TaskProgress extends Pick<TaskRow, "id" | "title"> {
    state: Extract<TaskState, "queued" | "running" | "waiting">;
    /** What a running task is doing right now, such as "Searching the web…". */
    activity?: string;
}

const stateLabels: Record<TaskState, string> = {
    queued: "queued",
    running: "running",
    waiting: "waiting for your approval",
    done: "done",
    failed: "failed",
    cancelled: "cancelled",
    interrupted: "cut off by a restart",
};

/** The agent, as a task needs it. `src/main_bot.ts` provides it, because its tools include the ones below. */
export interface TaskAgent {
    /** Must call `onPause` with the approval's ID before it shows the owner any buttons, and stop if that throws. */
    run(options: {
        task: Pick<TaskRow, "id" | "title">;
        messages: ModelMessage[];
        abortSignal: AbortSignal;
        onPause(approvalId: string): Promise<void>;
        /** Called with what the run is doing, whenever that changes. */
        onActivity(activity: string): void;
    }): Promise<RunResult>;
    /** Adds what the owner was sent to the chat's history. Must not throw. */
    remember(title: string, report: string, outside: boolean): Promise<unknown>;
}

interface BackgroundTasksOptions {
    database: Database;
    /** Sends a result to the owner, or keeps it and tries again later. Throws only if it could do neither. */
    deliver(text: string): Promise<unknown>;
    maxRunning?: number;
    /** Queued and running tasks together. */
    maxPending?: number;
    /** For each stretch of work. Waiting in the queue or for an approval doesn't count. */
    timeoutMs?: number;
    /** How long a stopped run may take to wind down before its slot is freed anyway. */
    windDownMs?: number;
    retryMs?: number;
    now?: () => Date;
    /** Called with all unfinished tasks whenever one changes, starts or ends. */
    onProgress?(tasks: TaskProgress[]): void;
}

interface Job {
    id: number;
    /** The conversation so far, if the task continues after an approval. */
    messages?: ModelMessage[];
}

interface Run {
    id: number;
    controller: AbortController;
    stoppedBy?: "cancel" | "timeout" | "shutdown";
}

export type BackgroundTasks = ReturnType<typeof createBackgroundTasks>;

/** Drizzle's own message quotes every parameter, which here includes prompts and results. */
const withoutParameters = (error: unknown) => error instanceof DrizzleQueryError ? error.cause : error;

function stop(run: Run, reason: NonNullable<Run["stoppedBy"]>) {
    run.stoppedBy ??= reason;
    run.controller.abort();
}

/**
 * Runs the agent on tasks of their own, next to the owner's chat. The database has the state of every
 * task, and each change checks the state it starts from, so a cancelled task can't come back to life.
 *
 * After a restart, tasks that never started still run. Ones that did are only reported, because
 * running them again could repeat what they already did.
 */
export function createBackgroundTasks({
    database,
    deliver,
    maxRunning = 2,
    maxPending = 10,
    timeoutMs = 15 * MINUTE_MS,
    windDownMs = 15_000,
    retryMs = MINUTE_MS,
    now = () => new Date(),
    onProgress,
}: BackgroundTasksOptions) {
    const runs = new Set<Run>();
    /** Kept next to the database, so that a step of a task doesn't need a query to be shown. */
    const progress = new Map<number, TaskProgress>();
    let queue: Job[] = [];
    let agent: TaskAgent | undefined;
    // The model can start several tasks at once, which must not get around the limit.
    const addInTurn = createQueue();

    const showProgress = () => onProgress?.([...progress.values()].sort((a, b) => a.id - b.id));

    /** Records a task's new state. A changed state drops the activity, which belonged to the old one. */
    function setProgress({ id, title, state }: Pick<TaskRow, "id" | "title" | "state">) {
        if (isUnfinished(state)) {
            progress.set(id, { id, title, state });
        } else {
            progress.delete(id);
        }
    }

    /** Changes a task if it is still in one of the given states. */
    async function change(id: number, from: TaskState[], changes: Partial<TaskRow>) {
        const [row] = await database.update(backgroundTasks)
            .set(changes)
            .where(and(eq(backgroundTasks.id, id), inArray(backgroundTasks.state, from)))
            .returning();
        if (row) {
            setProgress(row);
            showProgress();
        }
        return row;
    }

    function setActivity(id: number, activity: string) {
        const task = progress.get(id);
        if (task?.state === "running" && task.activity !== activity) {
            progress.set(id, { ...task, activity });
            showProgress();
        }
    }

    /** Repeats a write until it works, since the work behind it can't be repeated. Gives up on shutdown. */
    async function persist<T>(write: () => Promise<T>): Promise<T | undefined> {
        while (agent) {
            try {
                return await write();
            } catch (error) {
                console.error("Could not save a background task; retrying:", withoutParameters(error));
                await new Promise<void>((resolve) => {
                    setTimeout(resolve, retryMs).unref();
                });
            }
        }
    }

    /** Sends a saved report. It stays saved until then, so a crash can repeat a report but not lose it. */
    async function sendReport({ id, title, report, outside }: TaskRow) {
        if (!report) {
            return;
        }
        try {
            await deliver(report);
            void agent?.remember(title, report, outside);
            await database.update(backgroundTasks).set({ report: null }).where(eq(backgroundTasks.id, id));
        } catch (error) {
            console.error(`Could not report background task ${id}; retrying on the next start:`, withoutParameters(error));
        }
    }

    async function finish(
        { id, title }: Pick<TaskRow, "id" | "title">,
        from: TaskState[],
        state: "done" | "failed" | "interrupted",
        details: string,
        outside?: boolean,
    ) {
        const headline = {
            done: `✅ Background task ${id} is done: ${title}`,
            failed: `⚠️ Background task ${id} failed: ${title}`,
            interrupted: `⚠️ Background task ${id} was cut off by a restart: ${title}`,
        }[state];
        const row = await persist(() =>
            change(id, from, { state, report: `${headline}\n\n${details}`, finishedAt: now(), outside }));
        if (row) {
            await sendReport(row);
        }
    }

    /** Runs the agent until it is done, pauses for approval or is stopped, and records how it went. */
    async function work({ id, messages }: Job, run: Run) {
        // "running" as well, in case an earlier attempt was saved but its answer got lost.
        const task = await persist(() => change(id, ["queued", "running"], { state: "running", startedAt: now() }));
        if (!task || !agent) {
            return;
        }

        const { signal } = run.controller;
        const timer = setTimeout(() => stop(run, "timeout"), timeoutMs);
        let paused = false;
        let result: RunResult | undefined;
        let failure = "";
        try {
            result = await Promise.race([
                agent.run({
                    task,
                    messages: messages ?? [{
                        role: "user",
                        content: `[${formatViennaTime(new Date())}] ${TASK_INSTRUCTIONS}\n\n${task.prompt}`,
                        ...(task.outside ? { providerOptions: OUTSIDE_REPLY } : {}),
                    }],
                    abortSignal: signal,
                    onActivity: (activity) => setActivity(id, activity),
                    async onPause(approvalId) {
                        if (!await change(id, ["running"], { state: "waiting", approvalId })) {
                            await revokeApproval(approvalId);
                            throw new Error("The task was cancelled.");
                        }
                        paused = true;
                        clearTimeout(timer);
                    },
                }),
                new Promise<never>((_, reject) => {
                    const giveUp = () => setTimeout(() => reject(new Error("It did not stop in time.")), windDownMs).unref();
                    if (signal.aborted) {
                        giveUp();
                    }
                    signal.addEventListener("abort", giveUp, { once: true });
                }),
            ]);
        } catch (error) {
            console.error(`Background task ${id} failed:`, withoutParameters(error));
            failure = error instanceof Error ? error.message : String(error);
        } finally {
            clearTimeout(timer);
        }

        const text = result?.text.trim() ?? "";
        const outside = task.outside || (result !== undefined && replyMayQuoteOutsideContent(result.messages));
        if (run.stoppedBy === "shutdown") {
            // The next start reports it.
            return;
        }
        if (run.stoppedBy === "cancel") {
            // Lists what had already run, which the owner can't know otherwise.
            const row = text && await persist(() => change(id, ["cancelled"], {
                report: `🚫 Background task ${id} was cancelled: ${task.title}\n\n${text}`,
                outside,
            }));
            return row ? sendReport(row) : undefined;
        }
        if (result?.status === "waiting") {
            // The final reply won't repeat what was said before the pause.
            if (text) {
                const update = `💬 Background task ${id}: ${task.title}\n\n${text}`;
                await deliver(update);
                void agent?.remember(task.title, update, outside);
            }
            return;
        }
        const from: TaskState[] = [paused ? "waiting" : "running"];
        if (run.stoppedBy === "timeout") {
            const limit = `It was stopped after ${Math.round(timeoutMs / MINUTE_MS)} minutes.`;
            return finish(task, from, "failed", [limit, text || failure].filter(Boolean).join("\n\n"), outside);
        }
        return result
            ? finish(task, from, "done", text || "It ended without a final reply.", outside)
            : finish(task, from, "failed", failure, outside);
    }

    /** Starts queued tasks while there are free slots. */
    function fillSlots() {
        while (agent && runs.size < maxRunning) {
            const job = queue.shift();
            if (!job) {
                return;
            }
            const run: Run = { id: job.id, controller: new AbortController() };
            runs.add(run);
            void work(job, run)
                .catch((error) => console.error(`Error in background task ${job.id}:`, withoutParameters(error)))
                .finally(() => {
                    runs.delete(run);
                    fillSlots();
                });
        }
    }

    function enqueue(id: number) {
        queue.push({ id });
        fillSlots();
    }

    /** Withdraws an approval request, so that its buttons no longer do anything. */
    const revokeApproval = (id: string) => database.update(toolApprovals)
        .set({ state: "denied", messages: [] })
        .where(and(eq(toolApprovals.id, id), eq(toolApprovals.state, "pending")));

    /** Adds a task. `outside` tells whether someone else's text could have shaped it. */
    const add = (task: Pick<TaskRow, "title" | "prompt" | "outside">) => addInTurn(async () => {
        const [pending] = await database.select({ tasks: count() }).from(backgroundTasks)
            .where(inArray(backgroundTasks.state, ["queued", "running"]));
        if (pending && pending.tasks >= maxPending) {
            throw new Error(`There are already ${pending.tasks} background tasks queued or running. Wait for one to finish or cancel one.`);
        }
        const [saved] = await database.insert(backgroundTasks).values({ ...task, createdAt: now() }).returning();
        setProgress(saved!);
        enqueue(saved!.id);
        showProgress();
        return saved!;
    });

    /**
     * Adds the follow-up of a watch, once however often it is called. The limit doesn't apply, because
     * nobody could try again later, and the number of watches is limited too.
     */
    const addForWatch = (watchId: number, task: Pick<TaskRow, "title" | "prompt" | "outside">) => addInTurn(async () => {
        const [saved] = await database.insert(backgroundTasks).values({ ...task, watchId, createdAt: now() })
            .onConflictDoNothing({ target: backgroundTasks.watchId })
            .returning();
        if (saved) {
            setProgress(saved);
            enqueue(saved.id);
            showProgress();
            return;
        }
        // An earlier attempt was saved, but its answer may have got lost before the task was queued.
        const [existing] = await database.select().from(backgroundTasks).where(eq(backgroundTasks.watchId, watchId));
        const isKnown = [...queue, ...runs].some(({ id }) => id === existing?.id);
        if (existing?.state === "queued" && !existing.startedAt && !isKnown) {
            enqueue(existing.id);
        }
    });

    /** Cancels an unfinished task. Returns undefined if there is none with this ID. */
    async function cancel(id: number) {
        const row = await change(id, UNFINISHED, { state: "cancelled", finishedAt: now() });
        if (!row) {
            return;
        }
        queue = queue.filter((job) => job.id !== id);
        for (const run of runs) {
            if (run.id === id) {
                stop(run, "cancel");
            }
        }
        if (row.approvalId) {
            // `resume` refuses a cancelled task anyway.
            await revokeApproval(row.approvalId)
                .catch((error) => console.error("Could not withdraw an approval request:", withoutParameters(error)));
        }
        return row;
    }

    /** Fails tasks whose approval request was never answered. */
    async function expireApprovals() {
        const expired = await database.select({ id: backgroundTasks.id, title: backgroundTasks.title })
            .from(backgroundTasks)
            .innerJoin(toolApprovals, eq(toolApprovals.id, backgroundTasks.approvalId))
            .where(and(
                eq(backgroundTasks.state, "waiting"),
                eq(toolApprovals.state, "pending"),
                lt(toolApprovals.createdAt, new Date(now().getTime() - APPROVAL_EXPIRY_MS)),
            ));
        await Promise.all(expired.map(expire));
    }

    const expire = (task: Pick<TaskRow, "id" | "title">) =>
        finish(task, ["waiting"], "failed", "The approval request expired before you answered it.");

    async function findByApproval(approvalId: string) {
        const [row] = await database.select().from(backgroundTasks).where(eq(backgroundTasks.approvalId, approvalId));
        return row;
    }

    /** Continues a paused task once a slot is free. Returns false if it is no longer waiting. */
    async function resume(id: number, messages: ModelMessage[]): Promise<boolean> {
        const row = await persist(() => change(id, ["waiting"], { state: "queued" }));
        if (!row) {
            return false;
        }
        // Ahead of the others, because the owner just tapped the button.
        queue.unshift({ id, messages });
        fillSlots();
        return true;
    }

    /** All unfinished tasks and the last few finished ones, newest first. */
    async function list() {
        await expireApprovals();
        const [unfinished, finished] = await Promise.all([
            database.select().from(backgroundTasks)
                .where(inArray(backgroundTasks.state, UNFINISHED))
                .orderBy(desc(backgroundTasks.id)),
            database.select().from(backgroundTasks)
                .where(isNotNull(backgroundTasks.finishedAt))
                .orderBy(desc(backgroundTasks.finishedAt), desc(backgroundTasks.id))
                .limit(MAX_FINISHED_LISTED),
        ]);
        return [...unfinished, ...finished];
    }

    /** Picks up where the last process ended. Call it before any message can come in. */
    async function start(taskAgent: TaskAgent) {
        agent = taskAgent;
        const cutOff = await database.select({ id: backgroundTasks.id, title: backgroundTasks.title, state: backgroundTasks.state })
            .from(backgroundTasks)
            .leftJoin(toolApprovals, eq(toolApprovals.id, backgroundTasks.approvalId))
            .where(or(
                eq(backgroundTasks.state, "running"),
                // Approved, but the restart came before it could continue.
                and(eq(backgroundTasks.state, "queued"), isNotNull(backgroundTasks.startedAt)),
                and(eq(backgroundTasks.state, "waiting"), or(isNull(toolApprovals.id), ne(toolApprovals.state, "pending"))),
            ));
        const unreported = await database.select().from(backgroundTasks).where(isNotNull(backgroundTasks.report));
        const queued = await database.select({ id: backgroundTasks.id }).from(backgroundTasks)
            .where(and(eq(backgroundTasks.state, "queued"), isNull(backgroundTasks.startedAt)))
            .orderBy(asc(backgroundTasks.id));
        const unfinished = await database.select({ id: backgroundTasks.id, title: backgroundTasks.title, state: backgroundTasks.state })
            .from(backgroundTasks)
            .where(inArray(backgroundTasks.state, UNFINISHED));
        const cutOffIds = new Set(cutOff.map(({ id }) => id));
        unfinished.filter(({ id }) => !cutOffIds.has(id)).forEach(setProgress);
        // Even with nothing to show, so that the board from before the restart goes away.
        showProgress();

        // In the background, so that a slow Telegram doesn't delay the start.
        void Promise.all([
            ...unreported.map(sendReport),
            ...cutOff.map((task) => finish(task, [task.state], "interrupted",
                "Part of the work may already be done, so I did not start it again. Ask me to if you want that.")),
            expireApprovals(),
        ]).catch((error) => console.error("Could not clean up background tasks:", withoutParameters(error)));

        queue = queued;
        fillSlots();
        console.log(`Background tasks started: ${queued.length} queued, ${cutOff.length} cut off by the restart.`);
    }

    /** Stops all runs so that the process can exit. */
    function shutDown() {
        agent = undefined;
        queue = [];
        runs.forEach((run) => stop(run, "shutdown"));
    }

    /** Handles `/tasks` and returns the reply. */
    async function describeTasks(): Promise<string> {
        const tasks = await list();
        if (tasks.length === 0) {
            return "There are no background tasks.";
        }
        return [
            ...tasks.map(({ id, title, state, createdAt, finishedAt }) =>
                `${id}. ${title}\n${stateLabels[state]}, ${formatViennaTime(finishedAt ?? createdAt)}`),
            ...(tasks.some(({ state }) => UNFINISHED.includes(state)) ? ["Cancel one with /cancel <number>."] : []),
        ].join("\n\n");
    }

    /** Handles `/cancel <number>` and returns the reply. */
    async function handleCancelCommand(argument: string | undefined): Promise<string> {
        if (!argument || !/^\d+$/.test(argument)) {
            return "Usage: /cancel <number>. See the numbers with /tasks.";
        }
        const cancelled = await cancel(Number(argument));
        return cancelled
            ? `Cancelled background task ${cancelled.id}: ${cancelled.title}`
            : `No unfinished background task has the number ${argument}.`;
    }

    const reportError = (error: unknown) => {
        console.error("Error in a background task tool:", withoutParameters(error));
        const reason = error instanceof Error ? error.message : String(error);
        return { error: error instanceof DrizzleQueryError ? "The database could not be reached." : reason };
    };

    const tools = {
        startBackgroundTask: tool({
            description: "Hand longer work, such as research or many steps, to a copy of yourself that runs in the background while the owner keeps chatting with you. Use it when the owner asks for that or the work would clearly take minutes; do quick things yourself. The result is sent to the owner by itself, so just say that it started and don't wait for it or check on it. To wait for something outside of you, use manageWatches instead.",
            inputSchema: z.object({
                title: z.string().trim().min(1).max(100).describe("A few words that tell the owner which task this is."),
                prompt: z.string().trim().min(1).max(10_000).describe("Complete instructions. The task doesn't see this chat, so include everything it needs, and the language to reply in."),
            }),
            execute: async ({ title, prompt }, { messages }) => {
                try {
                    // One line, so that a title can't look like a message of its own.
                    const task = await add({
                        title: title.replace(/\s+/g, " "),
                        prompt,
                        outside: hasReadOutsideContent(messages),
                    });
                    return { id: task.id, state: task.state };
                } catch (error) {
                    return reportError(error);
                }
            },
        }),
        listBackgroundTasks: tool({
            description: "List the unfinished background tasks and the last few finished ones. The results themselves are in the chat; use searchHistory for older ones.",
            inputSchema: z.object({}),
            execute: async () => {
                try {
                    return (await list()).map(({ id, title, prompt, state, createdAt, startedAt, finishedAt }) => ({
                        id,
                        title,
                        prompt,
                        state: stateLabels[state],
                        created: formatViennaTime(createdAt),
                        started: startedAt && formatViennaTime(startedAt),
                        finished: finishedAt && formatViennaTime(finishedAt),
                    }));
                } catch (error) {
                    return reportError(error);
                }
            },
        }),
        cancelBackgroundTask: tool({
            description: "Cancel a queued, running or waiting background task. What it already did stays done.",
            inputSchema: z.object({ id: z.number().int().describe("The task's ID.") }),
            execute: async ({ id }) => {
                try {
                    return await cancel(id) ? { cancelled: id } : { error: `No unfinished background task has the ID ${id}.` };
                } catch (error) {
                    return reportError(error);
                }
            },
        }),
    };

    return { add, addForWatch, cancel, list, findByApproval, resume, expire, start, shutDown, describeTasks, handleCancelCommand, tools };
}
