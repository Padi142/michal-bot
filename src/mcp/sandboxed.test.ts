import { createClient } from "@libsql/client";
import { afterEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { tmpdir } from "node:os";
import * as schema from "../db/schema";
import { callTool, findServer } from "./connection";
import { pickProxyVariables, type Sandboxes } from "./sandbox/sandboxes";
import { createMcpServers } from "./servers";
import { getRedirectUrl } from "./sign_in";

const BRIDGE = new URL("./sandbox/bridge.mjs", import.meta.url).pathname;
const STDIO_SERVER = new URL("./test_stdio_server.ts", import.meta.url).pathname;
const cleanUps: Array<() => unknown> = [];
afterEach(() => cleanUps.splice(0).forEach((cleanUp) => cleanUp()));

/** Runs the bridge locally, as it runs in a sandbox, in front of a command. */
async function startBridge(command = `bun ${STDIO_SERVER}`, env: Record<string, string> = {}) {
    const token = crypto.randomUUID();
    const process = Bun.spawn(["bun", BRIDGE], {
        env: { ...Bun.env, ...env, MCP_TOKEN: token, MCP_COMMAND: command, MCP_PORT: "0", MCP_LOG: `${tmpdir()}/bridge-${token}.log` },
        stdout: "pipe",
        stderr: "ignore",
    });
    cleanUps.push(() => process.kill());
    const reader = process.stdout.getReader();
    let output = "";
    while (!/listening on (\d+)/.test(output)) {
        const { value, done } = await reader.read();
        if (done) {
            throw new Error(`The bridge stopped: ${output}`);
        }
        output += new TextDecoder().decode(value);
    }
    const url = `http://127.0.0.1:${output.match(/listening on (\d+)/)![1]}/mcp`;
    return { process, url, token };
}

test("finds a server's own proxy variables in its files, but not exceptions or standard ones", () => {
    const found = "ALZA_PROXY_URL\nNO_PROXY\nALZA_NO_PROXY\nHTTPS_PROXY\nPROXY\nSCRAPER_PROXY\nPLAYWRIGHT_PROXY_SERVER\nPROXY_URL\nALZA_PROXY_URL\nMYPROXYTHING";
    expect(pickProxyVariables(found)).toEqual(["ALZA_PROXY_URL", "PLAYWRIGHT_PROXY_SERVER", "PROXY", "PROXY_URL", "SCRAPER_PROXY"]);
});

describe("bridge", () => {
    test("serves a stdio server to our client, from one process for all sessions", async () => {
        const { url, token } = await startBridge();
        const access = { headers: { Authorization: `Bearer ${token}` } };
        const { endpoint, tools } = await findServer(new URL(url), access, { fetch });
        expect(tools.map(({ name }) => name)).toEqual(["count", "proxy"]);
        const count = tools[0]!;
        expect(await callTool(endpoint, count, {}, access, { fetch })).toEqual({ text: "Called 1 times", failed: false });
        expect(await callTool(endpoint, count, {}, access, { fetch })).toEqual({ text: "Called 2 times", failed: false });
        expect((await fetch(url, { method: "POST", body: "{}" })).status).toBe(401);
    });

    test("explains a server that doesn't start", async () => {
        const { url, token } = await startBridge("echo 'Cannot find module dist/index.js' >&2; exit 3");
        const health = await fetch(new URL("/health", url), { headers: { authorization: `Bearer ${token}` } });
        expect(health.status).toBe(503);
        expect(await health.json()).toMatchObject({ ready: false, log: expect.stringContaining("Cannot find module") });
    });
});

/** Sandboxes that are local bridge processes. The stdio server reports its home connection as TEST_PROXY. */
function localSandboxes() {
    const running = new Map<string, { kill(): void }>();
    const launches: Array<{ hosts?: string[]; previous?: string }> = [];
    let next = 1;
    const sandboxes: Sandboxes = {
        hasHome: true,
        async launch(spec, { previous }) {
            launches.push({ hosts: spec.home?.hosts, previous });
            const id = previous && running.has(previous) ? previous : `sandbox-${next++}`;
            running.get(id)?.kill();
            const { process, url, token } = await startBridge(spec.start, { ...spec.env, TEST_PROXY: spec.home?.hosts.join(",") ?? "none" });
            running.set(id, process);
            const proxyVariables = spec.home && ["HTTPS_PROXY", ...spec.home.envNames];
            return { sandboxId: id, url, token, proxyVariables };
        },
        wake: async (id) => running.has(id),
        async stop(id) {
            running.get(id)?.kill();
            running.delete(id);
        },
    };
    return { sandboxes, running, launches };
}

describe("sandboxed servers", () => {
    async function setup() {
        const database = drizzle(createClient({ url: "file::memory:" }), { schema });
        await migrate(database, { migrationsFolder: "drizzle" });
        const local = localSandboxes();
        const redacted: string[] = [];
        const mcp = createMcpServers({
            database,
            botToken: "1:test",
            redirectUrl: getRedirectUrl(undefined),
            redirectLoads: false,
            sendSignInLink: async () => {},
            redactHistory: async (secret) => redacted.push(secret),
            sandboxes: local.sandboxes,
        });
        const call = { toolCallId: "call", messages: [], context: {} };
        type ManageInput = Parameters<typeof mcp.approval.manageMcpServers>[0];
        return {
            ...local,
            database,
            redacted,
            mcp,
            manage: (input: ManageInput) => mcp.tools.manageMcpServers.execute!(input, call),
            use: (tool: string) => mcp.tools.useMcpTool.execute!({ server: "counter", tool, arguments: {} }, call),
        };
    }

    test("run after approval, keep their state, and are set up again when the sandbox is gone", async () => {
        const { mcp, manage, use, running, launches, redacted, database } = await setup();
        const input = { action: "run", server: "Counter", start: `bun ${STDIO_SERVER}`, env: { API_KEY: "secret-api-key-123" } } as const;
        expect(await mcp.approval.manageMcpServers(input)).toBe("user-approval");
        expect(await manage(input)).toMatchObject({ connected: true, server: "counter", runsIn: "sandbox", homeConnection: "off" });
        expect(redacted).toEqual(["secret-api-key-123"]);
        expect(JSON.stringify(await database.select().from(schema.mcpServers))).not.toContain("secret-api-key-123");

        expect(await use("count")).toEqual({ result: "Called 1 times" });
        expect(await use("count")).toEqual({ result: "Called 2 times" });

        // E2B deleted the paused sandbox, so the next call sets the server up in a new one.
        await local(running).stopAll();
        expect(await use("count")).toEqual({ result: "Called 1 times" });
        expect(launches.map(({ previous }) => previous)).toEqual([undefined, undefined]);
        expect(await manage({ action: "list" })).toEqual([
            { server: "counter", host: "sandbox", tools: 2, trusted: false, needsSignIn: false, runsIn: "sandbox", homeConnection: "off" },
        ]);
    });

    test("use the home connection only for granted domains, after approval to turn it on", async () => {
        const { mcp, manage, use, launches, running } = await setup();
        await manage({ action: "run", server: "counter", start: `bun ${STDIO_SERVER}` });
        expect(await use("proxy")).toEqual({ result: "none" });

        const on = { action: "home" as const, server: "counter", hosts: ["*.alza.cz", "https://alza.sk/"], proxyEnv: ["ALZA_PROXY_URL"] };
        expect(await mcp.approval.manageMcpServers(on)).toBe("user-approval");
        expect(await mcp.describeCall({ toolName: "manageMcpServers", input: on } as never)).toContain("alza.cz, alza.sk");
        expect(await manage(on)).toEqual({ server: "counter", connected: true, homeConnection: ["alza.cz", "alza.sk"], proxyVariables: ["HTTPS_PROXY", "ALZA_PROXY_URL"] });
        expect(await use("proxy")).toEqual({ result: "alza.cz,alza.sk" });
        // Restarted in the same sandbox, without installing again.
        expect(launches.at(-1)).toEqual({ hosts: ["alza.cz", "alza.sk"], previous: "sandbox-1" });

        expect(await mcp.approval.manageMcpServers({ action: "home", server: "counter", hosts: [] })).toBeUndefined();
        expect(await manage({ action: "home", server: "counter", hosts: ["localhost"] })).toMatchObject({ error: expect.stringContaining("not a domain") });

        expect(await manage({ action: "remove", server: "counter" })).toEqual({ removed: "counter" });
        expect(running.size).toBe(0);
    });

    test("explain what's missing without sandboxes", async () => {
        const database = drizzle(createClient({ url: "file::memory:" }), { schema });
        await migrate(database, { migrationsFolder: "drizzle" });
        const mcp = createMcpServers({
            database, botToken: "1:test", redirectUrl: getRedirectUrl(undefined), redirectLoads: false,
            sendSignInLink: async () => {}, redactHistory: async () => {},
        });
        expect(await mcp.approval.manageMcpServers({ action: "run", start: "npx -y something" }))
            .toMatchObject({ type: "denied", reason: expect.stringContaining("E2B_API_KEY") });
    });
});

/** Stops every local sandbox, as if E2B had deleted them. */
const local = (running: Map<string, { kill(): void }>) => ({
    async stopAll() {
        for (const [id, process] of running) {
            process.kill();
            running.delete(id);
        }
    },
});
