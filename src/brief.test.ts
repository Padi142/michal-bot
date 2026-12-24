import { createClient } from "@libsql/client";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { collectBrief, handleBriefCommand } from "./brief";
import * as schema from "./db/schema";
import { hasReadOutsideContent } from "./outside_content";
import { createScheduler } from "./scheduler";

const now = new Date("2027-01-10T07:00:00Z");

async function setup() {
    const database = drizzle(createClient({ url: "file::memory:" }), { schema });
    await migrate(database, { migrationsFolder: "drizzle" });
    return database;
}

test("the brief covers only what needs attention", async () => {
    const database = await setup();
    const reminder = { chatId: 42, kind: "reminder" as const };
    await database.insert(schema.fridgeItems).values([
        { itemName: "expired milk", expiresOn: "2027-01-08" },
        { itemName: "brie", expiresOn: "2027-01-13T10:00:00" },
        { itemName: "SKIP later", expiresOn: "2027-01-14" },
        { itemName: "SKIP no date" },
    ]);
    await database.insert(schema.todos).values([{ task: "taxes" }, { task: "SKIP done", completed: true }]);
    await database.insert(schema.debtors).values([
        { debtor_name: "Bob", amount_owed: 200 },
        { debtor_name: "SKIP paid", amount_owed: 1, payed: true },
    ]);
    await database.insert(schema.scheduledMessages).values([
        // 23:30 today and 00:00 tomorrow in Vienna.
        { ...reminder, message: "lock the door", scheduledFor: "2027-01-10T22:30:00.000Z" },
        { ...reminder, message: "SKIP tomorrow", scheduledFor: "2027-01-10T23:00:00.000Z" },
        { ...reminder, message: "SKIP sent", scheduledFor: "2027-01-10T08:00:00.000Z", sent: true },
    ]);
    await database.insert(schema.friends).values({ name: "Alice", handle: "alice", chatId: 5 });
    await database.insert(schema.whatFriendsWantFromMe).values([
        { friendId: 1, request: "borrow the drill" },
        { friendId: 1, request: "SKIP fulfilled", fulfilled: true },
    ]);

    const brief = await collectBrief(database, now);
    for (const expected of ["expired milk", "brie", "taxes", "Bob", "lock the door", "Alice", "borrow the drill"]) {
        expect(brief).toContain(expected);
    }
    expect(brief).not.toContain("SKIP");
    // A friend's request must not be able to save a fact without a tap.
    expect(hasReadOutsideContent([{ role: "user", content: brief! }])).toBe(true);
});

test("there is no brief when nothing needs attention", async () => {
    expect(await collectBrief(await setup(), now)).toBeUndefined();
});

test("/brief turns the brief on, moves it and turns it off", async () => {
    const database = await setup();
    const scheduler = createScheduler({ database, sendText: async () => {}, sendReply: async () => {}, ownerChatId: () => 42, now: () => now });
    const brief = (argument?: string) => handleBriefCommand(argument, scheduler, now);

    expect(await brief()).toContain("is off");
    expect(await brief("25:00")).toContain("Usage");
    await brief("08:00");
    await brief("7:30");
    expect(await scheduler.list()).toMatchObject([{ kind: "brief", cron: "30 7 * * *" }]);
    expect(await brief()).toContain("11 January 2027 at 07:30");
    await brief("off");
    expect(await scheduler.list()).toEqual([]);
});
