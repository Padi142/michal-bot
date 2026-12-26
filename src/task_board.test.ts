import { createClient } from "@libsql/client";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import type { TaskProgress } from "./background_tasks";
import * as schema from "./db/schema";
import { createTaskBoard, renderBoard, type BoardMessages } from "./task_board";

const running = (id: number, activity?: string): TaskProgress => ({ id, title: `Task ${id}`, state: "running", activity });

/** A fake Telegram chat. `chat` maps message IDs to their current text. */
async function setup() {
    const database = drizzle(createClient({ url: "file::memory:" }), { schema });
    await migrate(database, { migrationsFolder: "drizzle" });
    const chat = new Map<number, string>();
    let nextId = 1;
    let edits = 0;
    const messages: BoardMessages = {
        send: async (text) => {
            chat.set(nextId, text);
            return nextId++;
        },
        edit: async (id, text) => {
            edits++;
            return chat.has(id) && Boolean(chat.set(id, text));
        },
        remove: async (id) => chat.delete(id),
    };
    const createBoard = () => createTaskBoard({ database, messages, intervalMs: 5, retryMs: 5 });
    return { chat, createBoard, edits: () => edits };
}

describe("task board", () => {
    test("keeps one message up to date and removes it when nothing is left", async () => {
        const { chat, createBoard } = await setup();
        const board = createBoard();
        board.show([running(1)]);
        board.show([running(1, "Searching the web…"), { id: 2, title: "Task 2", state: "waiting" }]);
        await board.settled();
        expect([...chat.values()]).toEqual([
            "⏳ Background tasks: 1 running, 1 waiting for you\n\n1. Task 1\nSearching the web…\n\n2. Task 2\nWaiting for your approval",
        ]);

        board.show([]);
        await board.settled();
        expect(chat.size).toBe(0);
    });

    test("only shows the latest of quick changes", async () => {
        const { chat, createBoard, edits } = await setup();
        const board = createBoard();
        board.show([running(1)]);
        for (const step of ["a", "b", "c", "d"]) {
            board.show([running(1, step)]);
        }
        await board.settled();
        expect(edits()).toBeLessThanOrEqual(1);
        expect([...chat.values()]).toEqual([renderBoard([running(1, "d")])]);
    });

    test("finds its message after a restart, and sends a new one if the old one was deleted", async () => {
        const { chat, createBoard } = await setup();
        const before = createBoard();
        before.show([running(1)]);
        await before.settled();

        const after = createBoard();
        after.show([]);
        await after.settled();
        expect(chat.size).toBe(0);

        const again = createBoard();
        again.show([running(2)]);
        await again.settled();
        chat.clear();
        again.show([running(3)]);
        await again.settled();
        expect([...chat.values()]).toEqual([renderBoard([running(3)])]);
    });
});
