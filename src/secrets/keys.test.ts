import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import * as schema from "../db/schema";
import { createMcpServers } from "../mcp/servers";
import { startTestServer, TEST_KEY } from "../mcp/test_server";
import { createVault } from "../mcp/vault";
import { createKeyTools } from "./keys";
import { createSavedSecrets } from "./saved";
import { createTestRequests, enter } from "./test_support";

const KEY = "DUMMY-key-0123456789";
const cleanUps: Array<() => unknown> = [];
let logged = "";
beforeEach(() => {
    logged = "";
    const spy = spyOn(console, "error").mockImplementation((...parts: unknown[]) => { logged += parts.map((part) => Bun.inspect(part)).join(" "); });
    cleanUps.push(() => spy.mockRestore());
});
afterEach(async () => {
    await Promise.all(cleanUps.splice(0).map((cleanUp) => cleanUp()));
    expect(logged).not.toContain(KEY);
    expect(logged).not.toContain(TEST_KEY);
});

type Options = Partial<Parameters<typeof createKeyTools>[0]>;

function setup(answer: (request: Request) => Response | Promise<Response>, options: Options = {}) {
    const requests = createTestRequests();
    cleanUps.push(requests.stop);
    requests.begin(async () => true);
    const seen: Request[] = [];
    const keys = createKeyTools({
        requests, canSave: true, connectMcp: async () => ({}), resolve: async () => ["93.184.215.14"],
        fetch: async (url, init) => {
            const request = new Request(url, init);
            seen.push(request);
            return answer(request);
        },
        ...options,
    });
    const input = { url: "https://api.test/v1/me", method: "GET" as const, contentType: "application/json" as const, keyHeader: "Authorization", purpose: "x" };
    async function call(changes: Partial<Parameters<NonNullable<typeof keys.tools.callApiWithKey.execute>>[0]> = {}, atExecution = {}) {
        const asked = await keys.approval.callApiWithKey({ ...input, ...changes }, { toolCallId: "call" });
        const spec = requests.getSpec("call");
        if (asked === "user-approval") {
            await enter(requests, "call", [KEY]);
        }
        const result = await keys.tools.callApiWithKey.execute!({ ...input, ...changes, ...atExecution }, { toolCallId: "call", messages: [], context: {} });
        return { asked, spec, result };
    }
    return { requests, keys, seen, call, input };
}

describe("one request with a key", () => {
    test("sends the key only where the owner saw it go, and hides it in the answer", async () => {
        const { call, seen } = setup((request) => Response.json({ you: request.headers.get("authorization"), hex: Buffer.from(KEY).toString("hex") }));
        const { spec, result } = await call({ method: "POST", body: '{"a":1}' });
        expect(spec!.action).toBe('Sends one request with the key in the header Authorization:\nPOST https://api.test/v1/me\n{"a":1}');
        expect(seen[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
        expect(result).toMatchObject({ status: 200, untrustedAnswer: '{"you":"Bearer [hidden]","hex":"[hidden]"}' });
    });

    test.each([
        ["another address", { url: "https://evil.test/v1/me" }],
        ["another path", { url: "https://api.test/v1/delete" }],
        ["another method", { method: "DELETE" }],
        ["another body", { body: "{}" }],
        ["another header", { keyHeader: "X-Other" }],
    ])("doesn't send it to %s than the owner approved", async (_, atExecution) => {
        const { call, seen } = setup(() => new Response("ok"));
        expect((await call({}, atExecution)).result).toEqual({ error: expect.stringContaining("No key was entered") });
        expect(seen).toEqual([]);
    });

    test("doesn't follow redirects, or reach private addresses", async () => {
        const redirecting = setup(() => Response.redirect("https://evil.test/"));
        expect((await redirecting.call()).result).toEqual({ error: expect.stringContaining("not followed") });
        expect(redirecting.seen).toHaveLength(1);
        for (const address of ["127.0.0.1", "100.82.53.91", "::1"]) {
            const { call, seen } = setup(() => new Response("ok"), { resolve: async () => [address] });
            expect((await call()).result).toEqual({ error: expect.stringContaining("public internet") });
            expect(seen).toEqual([]);
        }
    });

    test("keeps errors and long answers to itself", async () => {
        const failing = setup(() => { throw new Error(`Failed with Bearer ${KEY}`); });
        expect(JSON.stringify((await failing.call()).result)).not.toContain(KEY);
        const long = setup(() => new Response("x".repeat(2_000_000) + KEY));
        expect((await long.call()).result).toEqual({ error: expect.stringContaining("too long") });
        const cut = setup(() => new Response("x".repeat(15_990) + KEY));
        expect(JSON.stringify((await cut.call()).result)).not.toContain(KEY.slice(0, 8));
    });

    test.each([
        ["a password in the address", { url: "https://a:b@api.test/" }, "password"],
        ["a header with another meaning", { keyHeader: "Host" }, "Host"],
        ["cookies", { keyHeader: "cookie" }, "cookie"],
    ])("isn't asked for with %s", async (_, changes, reason) => {
        const { call, requests } = setup(() => new Response("ok"));
        expect((await call(changes)).asked).toMatchObject({ type: "denied", reason: expect.stringContaining(reason) });
        expect(requests.isPrepared("call")).toBe(false);
    });

    test("says what is missing instead of asking when it isn't safe here", async () => {
        const { call } = setup(() => new Response("ok"), { unavailable: "PUBLIC_URL is not set." });
        expect((await call()).asked).toMatchObject({ type: "denied", reason: expect.stringContaining("PUBLIC_URL is not set.") });
    });
});

describe("an MCP server with a key", () => {
    async function setupMcp(options: Parameters<typeof startTestServer>[0] = { access: "key" }) {
        const server = startTestServer(options);
        cleanUps.push(server.stop);
        const database = drizzle(createClient({ url: "file::memory:" }), { schema });
        await migrate(database, { migrationsFolder: "drizzle" });
        const saved = createSavedSecrets({ database, key: crypto.getRandomValues(new Uint8Array(32)) });
        const start = () => createMcpServers({
            database, savedSecrets: saved, botToken: "1:test", redirectUrl: "http://127.0.0.1/mcp/callback", redirectLoads: false,
            sendSignInLink: async () => {}, redactHistory: async () => {},
        });
        const call = { toolCallId: "use", messages: [], context: {} };
        const use = (mcp: ReturnType<typeof start>, tool: string) => mcp.tools.useMcpTool.execute!({ server: "127-0-0-1", tool, arguments: {} }, call);
        const dump = async () => JSON.stringify([await database.select().from(schema.mcpServers), await database.select().from(schema.savedSecrets)]);
        return { server, database, saved, start, use, dump, link: `${server.origin}/mcp` };
    }

    test("works after a restart, with the key only in its own encrypted row", async () => {
        const { start, use, dump, link, saved, database } = await setupMcp();
        const connected = await start().connectWithKey({ link, header: "Authorization", key: TEST_KEY });
        expect(connected).toMatchObject({ connected: true });
        const echoed = await use(start(), "echo_request");
        expect(JSON.stringify(echoed)).toContain("Bearer [hidden]");
        expect(JSON.stringify([connected, echoed]) + await dump()).not.toContain(TEST_KEY);

        // Someone with the database and the bot token still doesn't have it.
        const [row] = await database.select().from(schema.mcpServers);
        const opened = JSON.stringify(await createVault("1:test").open(row!.secrets));
        expect(opened).toContain("savedKeyHeader");
        expect(opened).not.toContain(TEST_KEY);
        expect(await database.select().from(schema.savedSecrets)).toHaveLength(1);
        await saved.handleCommand("revoke", "1");
        expect(await use(start(), "search")).toEqual({ error: expect.stringContaining("was removed") });
    });

    test("leaves nothing behind when the key is wrong or the server is removed", async () => {
        const { start, database, link } = await setupMcp();
        const failed = await start().connectWithKey({ link, header: "X-API-Key", key: KEY });
        expect(failed).toHaveProperty("error");
        expect(JSON.stringify(failed)).not.toContain(KEY);
        expect(await database.select().from(schema.savedSecrets)).toEqual([]);

        const mcp = start();
        await mcp.connectWithKey({ link, header: "X-API-Key", key: TEST_KEY });
        await mcp.tools.manageMcpServers.execute!({ action: "remove", server: "127-0-0-1" }, { toolCallId: "x", messages: [], context: {} });
        expect(await database.select().from(schema.savedSecrets)).toEqual([]);
    });

    test("never takes the key to another address", async () => {
        const headers: Array<string | null> = [];
        const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => { headers.push(request.headers.get("x-api-key")); return new Response("no"); } });
        const redirecting = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.redirect(other.url.href, 307) });
        cleanUps.push(() => other.stop(true), () => redirecting.stop(true));
        const { start } = await setupMcp();
        expect(await start().connectWithKey({ link: redirecting.url.href, header: "X-API-Key", key: KEY })).toHaveProperty("error");
        expect(headers).toEqual([]);
    });
});
