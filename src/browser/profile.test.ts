import { createClient } from "@libsql/client";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import * as schema from "../db/schema";
import { createSavedSecrets } from "../secrets/saved";
import { createSavedProfileStore, type SavedProfile } from "./profile";

test("keeps the main browser's profile encrypted, apart from what /secrets manages", async () => {
    const database = drizzle(createClient({ url: "file::memory:" }), { schema });
    await migrate(database, { migrationsFolder: "drizzle" });
    const saved = createSavedSecrets({ database, key: crypto.getRandomValues(new Uint8Array(32)) });
    const store = createSavedProfileStore(saved);
    const profile: SavedProfile = {
        storage: { cookies: [{ name: "sid", value: "DUMMY-cookie", domain: "shop.test", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" }], origins: [] },
        tabs: ["https://shop.test/cart"],
        active: 0,
    };
    await store.save(profile);
    expect(await store.load()).toEqual(profile);
    expect(JSON.stringify(await database.select().from(schema.savedSecrets))).not.toContain("DUMMY-cookie");

    expect(await saved.handleCommand()).toBe("Nothing is saved.");
    await saved.handleCommand("revoke", "all");
    expect(await store.load()).toEqual(profile);

    await store.clear();
    expect(await store.load()).toBeUndefined();
});
