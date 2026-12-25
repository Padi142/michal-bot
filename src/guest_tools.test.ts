import { createClient } from "@libsql/client";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import * as schema from "./db/schema";
import { createGuestTools } from "./guest_tools";

async function setup() {
    const database = drizzle(createClient({ url: "file::memory:" }), { schema });
    await migrate(database, { migrationsFolder: "drizzle" });
    const [alice] = await database.insert(schema.friends)
        .values({ name: "Alice", handle: "alice", chatId: 1, approved: true })
        .returning();
    return { database, alice: alice!, notifyOwner: async () => {} };
}

const options = { toolCallId: "call", messages: [], context: {} };

describe("createGuestTools", () => {
    test("offers a stranger nothing but a friend request", async () => {
        const deps = await setup();
        const tools = createGuestTools({ chatId: 2, username: "mallory", friend: undefined }, deps);
        expect(Object.keys(tools)).toEqual(["createFriendRequest"]);

        // Even if the model is talked into passing someone else's ID, Telegram's is used.
        await tools.createFriendRequest!.execute!({ name: "Alice", chatId: 1 }, options);
        expect(await deps.database.select().from(schema.friends)).toMatchObject([
            { name: "Alice", chatId: 1, approved: true },
            { name: "Alice", chatId: 2, handle: "mallory", approved: false },
        ]);
    });

    test("files one friend request, even when two messages arrive at once", async () => {
        const { database } = await setup();
        const notices: string[] = [];
        const deps = { database, notifyOwner: async (text: string) => notices.push(text) };
        await Promise.all([1, 2].map(() =>
            createGuestTools({ chatId: 2, username: "bob", friend: undefined }, deps)
                .createFriendRequest!.execute!({ name: "Bob" }, options)));

        const requests = await database.select().from(schema.friends).where(eq(schema.friends.chatId, 2));
        expect(requests).toMatchObject([{ name: "Bob", handle: "bob", approved: false, pronouns: null }]);
        expect(notices).toHaveLength(1);
    });

    test("offers nothing while a friend request is pending", async () => {
        const { alice, ...deps } = await setup();
        const friend = { ...alice, approved: false };
        expect(createGuestTools({ chatId: 1, username: "alice", friend }, deps)).toEqual({});
    });

    test("files an approved friend's request under their own record", async () => {
        const { alice, ...deps } = await setup();
        const tools = createGuestTools({ chatId: 1, username: "alice", friend: alice }, deps);
        await tools.createRequest!.execute!({ requestText: "Bring cheese", chatId: 99 }, options);

        expect(await deps.database.select().from(schema.whatFriendsWantFromMe)).toMatchObject([
            { friendId: alice.id, request: "Bring cheese" },
        ]);
    });
});
