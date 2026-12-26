import { createClient } from "@libsql/client";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import * as schema from "../db/schema";
import { findUnsafeSetup, loadSecretsKey } from "./config";
import { verifyInitData } from "./init_data";
import type { SecretSpec } from "./requests";
import { createSavedSecrets, parseSecretsKey, type SecretScope } from "./saved";
import { createFormRoutes } from "./server";
import { BOT_TOKEN, createTestRequests, enter, OWNER_ID, signInitData } from "./test_support";

const PASSWORD = "DUMMY-correct-horse";
const scope: SecretScope = { kind: "browser", origin: "https://shop.test", target: "password" };
const spec: SecretSpec = {
    scope, action: "Enters it into shop.test", purpose: "To sign in",
    fields: [{ label: "Password", kind: "password" }], saving: "optional",
};
const codeSpec: SecretSpec = { ...spec, fields: [{ label: "Code", kind: "code" }], saving: "never" };

function setup(options: Parameters<typeof createTestRequests>[0] = {}) {
    const requests = createTestRequests(options);
    const answers: Array<{ approvalId: string; approved: boolean; reason?: string }> = [];
    requests.begin(async (approvalId, approved, reason) => {
        const isFirst = !answers.some((earlier) => earlier.approvalId === approvalId);
        answers.push({ approvalId, approved, reason });
        return isFirst;
    });
    requests.prepare("call", spec);
    return { requests, answers };
}

async function setupSaved(key = crypto.getRandomValues(new Uint8Array(32))) {
    const database = drizzle(createClient({ url: "file::memory:" }), { schema });
    await migrate(database, { migrationsFolder: "drizzle" });
    return { database, saved: createSavedSecrets({ database, key }), key };
}

describe("Telegram's proof", () => {
    const now = new Date("2027-01-10T12:00:00Z");
    const check = (initData: string) => verifyInitData(initData, { botToken: BOT_TOKEN, ownerId: OWNER_ID, notBefore: now, now });

    test("is accepted for the owner", () => {
        expect(check(signInitData({ at: now }))).toMatch(/^[0-9a-f]{64}$/);
    });

    test.each([
        ["empty", ""],
        ["signed with another token", signInitData({ at: now, token: "2:other" })],
        ["from someone else", signInitData({ at: now, user: "43" })],
        ["from before the request", signInitData({ at: new Date(now.getTime() - 120_000) })],
        ["from the future", signInitData({ at: new Date(now.getTime() + 120_000) })],
        ["with another user added", signInitData({ at: now, user: "43" }).replace("43", "42")],
        ["with a field twice", `${signInitData({ at: now, user: "43" })}&user=${encodeURIComponent('{"id":42}')}`],
        ["with a field that wasn't signed", `${signInitData({ at: now })}&start_param=x`],
        ["without a hash", signInitData({ at: now }).replace(/hash=[^&]+/, "")],
        ["without a date", signInitData({ at: now, extra: { auth_date: "soon" } })],
        ["without a user", signInitData({ at: now, extra: { user: "null" } })],
    ])("is refused if it is %s", (_, initData) => {
        expect(check(initData)).toBeUndefined();
    });
});

describe("a form", () => {
    test("hands the values over once, only for what the owner saw", async () => {
        const { requests, answers } = setup();
        expect(await enter(requests, "call", [PASSWORD])).toEqual({ status: "sent" });
        expect(answers).toEqual([{ approvalId: "approval-call", approved: true, reason: undefined }]);
        expect(requests.take("call", spec)).toEqual([PASSWORD]);
        expect(requests.take("call", spec)).toBeUndefined();
    });

    test("trims spaces around a username, never around a password", async () => {
        const { requests } = setup();
        const login: SecretSpec = { ...spec, fields: [{ label: "E-mail", kind: "text" }, { label: "Password", kind: "password" }] };
        requests.prepare("login", login);
        expect(await enter(requests, "login", ["  owner@shop.test ", ` ${PASSWORD} `])).toEqual({ status: "sent" });
        expect(requests.take("login", login)).toEqual(["owner@shop.test", ` ${PASSWORD} `]);
    });

    test.each([
        ["another site", { ...spec, scope: { ...scope, origin: "https://evil.test" } }],
        ["another action", { ...spec, action: "Enters it somewhere else" }],
        ["other fields", { ...spec, fields: [{ label: "Password", kind: "text" as const }] }],
        ["nothing anymore", undefined],
    ])("gives nothing for %s, and is used up by that", async (_, other) => {
        const { requests } = setup();
        await enter(requests, "call", [PASSWORD]);
        expect(requests.take("call", other)).toBeUndefined();
        expect(requests.take("call", spec)).toBeUndefined();
    });

    test("gives nothing to another call", async () => {
        const { requests } = setup();
        await enter(requests, "call", [PASSWORD]);
        expect(requests.take("other", spec)).toBeUndefined();
    });

    test("can only be sent once, even twice at the same time", async () => {
        const { requests, answers } = setup();
        const id = requests.start("approval", "call");
        const initData = signInitData();
        const form = await requests.open(id, initData);
        if (form.status !== "form") throw new Error(form.status);
        const send = () => requests.submit(id, initData, { nonce: form.nonce, values: [PASSWORD] });
        expect((await Promise.all([send(), send()])).map(({ status }) => status).sort()).toEqual(["gone", "sent"]);
        expect((await send()).status).toBe("gone");
        expect(answers).toHaveLength(1);
    });

    test("needs its own nonce and the opening that got it", async () => {
        const { requests, answers } = setup();
        const id = requests.start("approval", "call");
        const [first, second] = [signInitData(), signInitData()];
        const old = await requests.open(id, first);
        const latest = await requests.open(id, second);
        if (old.status !== "form" || latest.status !== "form") throw new Error("not open");
        for (const [initData, nonce] of [[first, old.nonce], [second, old.nonce], [first, latest.nonce], [second, ""], ["", latest.nonce]] as const) {
            expect(await requests.submit(id, initData, { nonce, values: [PASSWORD] })).toEqual({ status: "gone" });
            expect(await requests.cancel(id, initData, nonce)).toEqual({ status: "gone" });
        }
        expect(answers).toEqual([]);
        expect((await requests.submit(id, second, { nonce: latest.nonce, values: [PASSWORD] })).status).toBe("sent");
    });

    test("can't be opened with the proof of another form", async () => {
        const { requests } = setup();
        requests.prepare("second", spec);
        const initData = signInitData();
        expect((await requests.open(requests.start("a", "call"), initData)).status).toBe("form");
        expect((await requests.open(requests.start("b", "second"), initData)).status).toBe("gone");
        expect((await requests.open("made-up", signInitData())).status).toBe("gone");
    });

    test("expires, and tells the run", async () => {
        const { requests, answers } = setup({ requestExpiryMs: 20 });
        const id = requests.start("approval", "call");
        await Bun.sleep(40);
        expect((await requests.open(id, signInitData())).status).toBe("gone");
        expect(answers).toMatchObject([{ approved: false, reason: expect.stringContaining("Don't ask for it in the chat") }]);
    });

    test("forgets the values if the run doesn't take them soon", async () => {
        const { requests } = setup({ deliveryExpiryMs: 20 });
        await enter(requests, "call", [PASSWORD]);
        await Bun.sleep(40);
        expect(requests.take("call", spec)).toBeUndefined();
    });

    test("forgets the values if the run was cancelled or already decided", async () => {
        const requests = createTestRequests();
        requests.begin(async () => false);
        requests.prepare("call", spec);
        expect(await enter(requests, "call", [PASSWORD])).toEqual({ status: "gone" });
        expect(requests.take("call", spec)).toBeUndefined();

        const denied = setup();
        const id = denied.requests.start("approval", "call");
        denied.requests.close("approval");
        expect((await denied.requests.open(id, signInitData())).status).toBe("gone");
    });

    test("can be cancelled, and is closed on shutdown", async () => {
        const { requests, answers } = setup();
        const id = requests.start("approval", "call");
        const initData = signInitData();
        const form = await requests.open(id, initData);
        if (form.status !== "form") throw new Error(form.status);
        expect(await requests.cancel(id, initData, form.nonce)).toEqual({ status: "cancelled" });
        expect(answers).toEqual([{ approvalId: "approval", approved: false, reason: undefined }]);

        const stopped = setup();
        const other = stopped.requests.start("approval", "call");
        stopped.requests.stop();
        expect((await stopped.requests.open(other, signInitData())).status).toBe("gone");
    });

    test("refuses values it can't protect, without repeating them, and can be corrected", async () => {
        const { requests } = setup();
        const id = requests.start("approval", "call");
        const initData = signInitData();
        const form = await requests.open(id, initData);
        if (form.status !== "form") throw new Error(form.status);
        for (const values of [["abc"], ["two\r\nlines"], ["x".repeat(5_000)], [], ["one", "two"], [""]]) {
            const reply = await requests.submit(id, initData, { nonce: form.nonce, values });
            expect(reply.status).toBe("invalid");
            for (const value of values.filter(({ length }) => length > 2 && length < 100)) {
                expect(JSON.stringify(reply)).not.toContain(value);
            }
        }
        expect((await requests.submit(id, initData, { nonce: form.nonce, values: [PASSWORD] })).status).toBe("sent");
    });
});

describe("saving", () => {
    test("only happens when the owner chooses it, encrypted, and can be used again for the same thing", async () => {
        const { database, saved } = await setupSaved();
        const { requests } = setup({ saved });
        await enter(requests, "call", [PASSWORD]);
        expect(await database.select().from(schema.savedSecrets)).toEqual([]);

        requests.take("call", spec);
        requests.prepare("again", spec);
        await enter(requests, "again", [PASSWORD], { save: true });
        const rows = JSON.stringify(await database.select().from(schema.savedSecrets));
        expect(rows).toContain("https://shop.test");
        expect(rows).not.toContain(PASSWORD);
        expect(rows).not.toContain(Buffer.from(PASSWORD).toString("base64").slice(0, 12));

        requests.prepare("later", spec);
        const id = requests.start("later", "later");
        const form = await requests.open(id, signInitData());
        expect(form).toMatchObject({ savedAt: expect.any(String) });
        // The page learns that something is saved, but not what.
        expect(JSON.stringify(form)).not.toContain(PASSWORD);
        requests.prepare("reuse", spec);
        expect(await enter(requests, "reuse", [], { useSaved: true })).toEqual({ status: "sent" });
        expect(requests.take("reuse", spec)).toEqual([PASSWORD]);
    });

    test("never happens with a code, whatever the form asks for", async () => {
        const { database, saved } = await setupSaved();
        const { requests } = setup({ saved });
        requests.prepare("code", codeSpec);
        expect(await enter(requests, "code", ["123456"], { save: true })).toEqual({ status: "sent" });
        expect(await database.select().from(schema.savedSecrets)).toEqual([]);
        requests.prepare("code2", codeSpec);
        expect((await enter(requests, "code2", [], { useSaved: true })).status).toBe("invalid");
    });

    test("binds values to their site, fields and key", async () => {
        const { database, saved } = await setupSaved();
        await saved.save(scope, "Password", [PASSWORD]);
        expect(await saved.open({ ...scope, origin: "https://evil.test" })).toBeUndefined();
        expect(await createSavedSecrets({ database, key: new Uint8Array(32) }).open(scope)).toBeUndefined();
        // Someone who can write to the database moves the row to their own site.
        await database.update(schema.savedSecrets).set({ origin: "https://evil.test" });
        expect(await saved.open({ ...scope, origin: "https://evil.test" })).toBeUndefined();
    });

    test("/secrets lists and revokes without showing values", async () => {
        const { saved } = await setupSaved();
        expect(await saved.handleCommand()).toBe("Nothing is saved.");
        await saved.save(scope, "Password", [PASSWORD]);
        await saved.save({ ...scope, origin: "https://other.test" }, "Password", [PASSWORD]);
        const list = await saved.handleCommand();
        expect(list).toContain("1. https://shop.test");
        expect(list).not.toContain(PASSWORD);
        expect(await saved.handleCommand("revoke", "1")).toContain("Removed Password for https://shop.test");
        expect(await saved.open(scope)).toBeUndefined();
        expect(await saved.handleCommand("revoke", "1")).toContain("No saved secret");
        expect(await saved.handleCommand("show", "2")).toContain("Usage");
        expect(await saved.handleCommand("revoke", "all")).toContain("Removed 1");
    });
});

describe("the page's server", () => {
    const publicUrl = new URL("https://assistant.test");
    const headers = { Origin: publicUrl.origin, "Content-Type": "application/json" };

    function serve() {
        const context = setup();
        const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: createFormRoutes(context.requests, publicUrl), fetch: () => new Response(null, { status: 404 }) });
        const post = (path: string, body: unknown, changes: Record<string, string> = {}) =>
            fetch(new URL(`/secret/${path}`, server.url), { method: "POST", headers: { ...headers, ...changes }, body: typeof body === "string" ? body : JSON.stringify(body) });
        return { ...context, server, post };
    }

    test("passes the values on, and only locks down the page", async () => {
        const { requests, server, post } = serve();
        const page = await fetch(new URL("/secret?r=x", server.url));
        const policy = page.headers.get("content-security-policy")!;
        expect(policy).toContain("default-src 'none'");
        expect(policy).not.toContain("unsafe");
        expect(page.headers.get("cache-control")).toBe("no-store");
        expect(page.headers.get("referrer-policy")).toBe("no-referrer");

        const id = requests.start("approval", "call");
        const initData = signInitData();
        const opened = await post("open", { id, initData, nonce: "" });
        const { nonce } = await opened.json() as { nonce: string };
        const sent = await post("submit", { id, initData, nonce, values: [PASSWORD] });
        expect(await sent.json()).toEqual({ status: "sent" });
        expect(requests.take("call", spec)).toEqual([PASSWORD]);
        await server.stop(true);
    });

    test("answers everything else the same, and never logs it", async () => {
        const { requests, server, post, answers } = serve();
        const id = requests.start("approval", "call");
        const initData = signInitData();
        const body = { id, initData, nonce: "", values: [PASSWORD] };
        const replies = await Promise.all([
            post("open", body, { Origin: "https://evil.test" }),
            post("open", body, { "Content-Type": "text/plain" }),
            post("open", { ...body, initData: signInitData({ user: "43" }) }),
            post("open", { ...body, id: "other" }),
            post("submit", body),
            post("submit", `{"values":["${PASSWORD}"`),
            post("submit", { ...body, values: PASSWORD }),
            post("submit", { ...body, values: ["x".repeat(100_000)] }),
        ]);
        for (const reply of replies) {
            expect([reply.status, await reply.text()]).toEqual([410, '{"status":"gone"}']);
        }
        expect((await fetch(new URL("/secret/submit?values=x", server.url))).status).toBe(404);
        expect(answers).toEqual([]);
        await server.stop(true);
    });
});

describe("setup", () => {
    const env = { OWNER_CHAT_ID: "42" };
    const safe = { hasPublicUrl: true, uid: 0 };

    test("is only used when nothing puts values at risk", () => {
        expect(findUnsafeSetup(env, safe)).toBeUndefined();
        expect(findUnsafeSetup({ ...env, DEBUG: "gramio:*:x".replace("*", "api") }, safe)).toBeUndefined();
        expect(findUnsafeSetup(env, { ...safe, hasPublicUrl: false })).toContain("PUBLIC_URL");
        expect(findUnsafeSetup(env, { ...safe, uid: 1000 })).toContain("Docker");
        for (const unsafe of [
            { OWNER_CHAT_ID: "-100123" }, { OWNER_USER_ID: "43" }, { DEBUG: "pw:api" }, { DEBUG: "*" },
            { BUN_CONFIG_VERBOSE_FETCH: "curl" }, { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
        ]) {
            expect([unsafe, findUnsafeSetup({ ...env, ...unsafe }, safe)]).toEqual([unsafe, expect.any(String)]);
        }
    });

    test("wants a real key of its own, and doesn't repeat a wrong one", () => {
        const key = Buffer.alloc(32, 7).toString("base64");
        expect(parseSecretsKey(key)).toHaveLength(32);
        expect(loadSecretsKey({})).toBeUndefined();
        for (const wrong of ["password123", Buffer.alloc(16, 7).toString("base64"), `${key}!`]) {
            expect(() => parseSecretsKey(wrong)).toThrow("32 random bytes");
            expect(() => parseSecretsKey(wrong)).not.toThrow(wrong);
        }
        expect(() => loadSecretsKey({ SECRETS_KEY: key, BOT_TOKEN: key })).toThrow("bot token");
    });
});
