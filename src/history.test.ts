import { createClient } from "@libsql/client";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import * as schema from "./db/schema";
import { createOwnerHistory } from "./history";

/** The owner's messages start with the time they were sent. */
const SENT_AT = /^\[\w+, \d+ \w+ \d{4} at \d\d:\d\d\] /;
const withoutTime = ({ role, content }: { role: string; content: string }) => ({ role, content: content.replace(SENT_AT, "") });

async function setup() {
    const database = drizzle(createClient({ url: "file::memory:" }), { schema });
    await migrate(database, { migrationsFolder: "drizzle" });
    // Each history stands for one process, so a second one simulates a restart.
    return { start: (configuredSize?: string) => createOwnerHistory({ database, configuredSize }) };
}

describe("owner history", () => {
    test("continues the conversation after a restart, limited to the context size", async () => {
        const { start } = await setup();
        const before = start();
        await before.add("user", "one");
        await before.add("assistant", "two");
        await before.add("user", "three");

        const after = start("2");
        const context = await after.loadContext();
        expect(context[1]?.content).toMatch(SENT_AT);
        expect(context.map(withoutTime)).toEqual([
            { role: "assistant", content: "two" },
            { role: "user", content: "three" },
        ]);
        expect(after.setContextSize(0)).toContain("between 1 and 100");
        expect(after.setContextSize(3)).toBeUndefined();
        expect(await after.loadContext()).toHaveLength(3);
    });

    test("starts fresh after clearing, but still finds the old messages", async () => {
        const { start } = await setup();
        const history = start();
        await history.add("user", "The gate code is 4711");
        await history.add("assistant", "Noted");
        expect(await history.clearContext()).toBe(2);

        const restarted = start();
        await restarted.add("user", "What was the gate code?");
        expect((await restarted.loadContext()).map(withoutTime)).toEqual([{ role: "user", content: "What was the gate code?" }]);
        // The question matches too, but the model already sees it.
        expect(await restarted.search("gate code")).toMatchObject([
            { role: "user", excerpt: "The gate code is 4711" },
        ]);
        expect(await restarted.clearContext()).toBe(1);
    });

    test("searches by word start, ignores accents, and treats FTS5 syntax as plain text", async () => {
        const { start } = await setup();
        const history = start();
        await history.add("user", "Koupit žluťoučký sýr");
        await history.add("user", "Zavolat mámě");
        await history.clearContext();

        const excerpts = async (query: string) => (await history.search(query)).map(({ excerpt }) => excerpt);
        expect(await excerpts("zlutouck")).toEqual(["Koupit žluťoučký sýr"]);
        expect(await excerpts('sýr" OR content:* NEAR(')).toEqual(["Koupit žluťoučký sýr"]);
        expect(await excerpts('mam NOT "zavolat')).toEqual(["Zavolat mámě"]);
        expect(await excerpts('"*^()-:')).toEqual([]);
    });
});
