import { eq } from "drizzle-orm";
import type { TaskProgress } from "./background_tasks";
import type { Database } from "./db/client";
import { taskBoard } from "./db/schema";

const MAX_LISTED = 15;
const BOARD_ROW = 1;

/** How the board reaches Telegram. */
export interface BoardMessages {
    /** Sends and pins a new message, and returns its ID. */
    send(text: string): Promise<number>;
    /** Resolves to false if the message is gone, so that a new one is needed. */
    edit(messageId: number, text: string): Promise<boolean>;
    /** Takes the message away, and also succeeds if it no longer exists. */
    remove(messageId: number): Promise<unknown>;
}

interface TaskBoardOptions {
    database: Database;
    messages: BoardMessages;
    /** Telegram limits edits, and a task can change its activity several times a second. */
    intervalMs?: number;
    retryMs?: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
});

/** The board's text: a summary that fits in the pinned bar, then a line per task. */
export function renderBoard(tasks: TaskProgress[]): string {
    const count = (state: TaskProgress["state"]) => tasks.filter((task) => task.state === state).length;
    const summary = ([[count("running"), "running"], [count("waiting"), "waiting for you"], [count("queued"), "queued"]] as const)
        .filter(([tasks]) => tasks > 0)
        .map(([tasks, label]) => `${tasks} ${label}`)
        .join(", ");
    const lines = tasks.slice(0, MAX_LISTED).map(({ id, title, state, activity }) => {
        const detail = { running: activity ?? "Working…", waiting: "Waiting for your approval", queued: "Queued" }[state];
        return `${id}. ${title}\n${detail}`;
    });
    if (tasks.length > MAX_LISTED) {
        lines.push(`…and ${tasks.length - MAX_LISTED} more. See /tasks.`);
    }
    return [`⏳ Background tasks: ${summary}`, ...lines].join("\n\n");
}

/**
 * Keeps one pinned message that lists the unfinished background tasks, and removes it once there are none.
 * Updates are coalesced, so only the latest list is shown, at most once per interval.
 */
export function createTaskBoard({ database, messages, intervalMs = 1_500, retryMs = 10_000 }: TaskBoardOptions) {
    /** What should be shown. Undefined means no message. */
    let target: string | undefined;
    let shown: string | undefined;
    let messageId: number | undefined;
    let stored: number | undefined;
    let loaded = false;
    let dirty = false;
    let syncing: Promise<void> | undefined;

    async function save(id: number | undefined) {
        if (id === undefined) {
            await database.delete(taskBoard);
        } else {
            await database.insert(taskBoard).values({ id: BOARD_ROW, messageId: id })
                .onConflictDoUpdate({ target: taskBoard.id, set: { messageId: id } });
        }
        stored = id;
    }

    async function apply(text: string | undefined) {
        if (!loaded) {
            // A message from before a restart is reused, or removed if nothing runs anymore.
            const [row] = await database.select().from(taskBoard).where(eq(taskBoard.id, BOARD_ROW));
            messageId = stored = row?.messageId;
            loaded = true;
        }
        if (text === undefined) {
            if (messageId !== undefined) {
                await messages.remove(messageId);
                messageId = shown = undefined;
            }
        } else if (text !== shown) {
            if (messageId === undefined || !await messages.edit(messageId, text)) {
                messageId = await messages.send(text);
            }
            shown = text;
        }
        if (messageId !== stored) {
            await save(messageId);
        }
    }

    /** Applies the latest list, then waits out the interval before the next one. Failures are retried. */
    async function sync() {
        while (dirty) {
            dirty = false;
            try {
                await apply(target);
                await sleep(intervalMs);
            } catch (error) {
                console.error("Could not update the task board:", error instanceof Error ? error.message : error);
                dirty = true;
                await sleep(retryMs);
            }
        }
    }

    function kick() {
        syncing ??= sync().finally(() => {
            syncing = undefined;
            // A change that came in as the loop ended.
            if (dirty) {
                kick();
            }
        });
    }

    /** Shows the given tasks. Call it with every change, including with none left. */
    function show(tasks: TaskProgress[]) {
        target = tasks.length > 0 ? renderBoard(tasks) : undefined;
        dirty = true;
        kick();
    }

    /** Resolves once the latest list is shown. For tests. */
    const settled = async () => {
        while (syncing) {
            await syncing;
        }
    };

    return { show, settled };
}
