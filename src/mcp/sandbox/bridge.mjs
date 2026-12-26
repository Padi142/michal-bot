// @ts-check
/**
 * Runs inside an E2B sandbox under plain Node, without packages. It serves one stdio MCP server over
 * Streamable HTTP, so that the bot can connect to it like to a hosted one (see src/mcp/sandbox/sandboxes.ts).
 *
 * All sessions share one server process, which therefore keeps its state, such as a sign-in, between calls.
 * The bridge initializes it once and answers every client's `initialize` with that result. It answers
 * the `server/discover` probe itself, because some stdio servers exit on any request before `initialize`.
 * Requests from the server to the client (sampling, roots, elicitation) are declined.
 *
 * Env: MCP_TOKEN (bearer token for every request), MCP_COMMAND (starts the server, run with bash in MCP_CWD),
 * MCP_PORT (default 8000; 0 picks one, printed on stdout), MCP_LOG (the server's stderr).
 */
import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const { MCP_TOKEN = "", MCP_COMMAND = "", MCP_CWD = process.cwd(), MCP_PORT = "8000", MCP_LOG = "/tmp/mcp-server.log" } = process.env;
const REQUEST_TIMEOUT_MS = 170_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const TAIL_LENGTH = 4_000;
const CLIENT_INFO = { name: "michal-sandbox-bridge", version: "1" };

/** @typedef {{ jsonrpc: "2.0", id?: string | number, method?: string, params?: unknown, result?: unknown, error?: unknown }} Message */

/** @type {import("node:child_process").ChildProcessWithoutNullStreams | undefined} */
let child;
/** @type {Promise<unknown> | undefined} */
let initialized;
/** @type {Map<number, { resolve: (message: Message) => void, reject: (error: Error) => void }>} */
const pending = new Map();
let nextId = 1;
/** The end of the server's stderr, for errors that need explaining. */
let tail = "";
let exits = 0;

/** @param {string} text */
function record(text) {
    tail = (tail + text).slice(-TAIL_LENGTH);
    try {
        appendFileSync(MCP_LOG, text);
    } catch {
        // The log is only a convenience.
    }
}

/** @param {Message} message */
function send(message) {
    child?.stdin.write(`${JSON.stringify(message)}\n`);
}

function start() {
    const { MCP_TOKEN: _token, ...env } = process.env;
    const started = spawn("bash", ["-c", MCP_COMMAND], { cwd: MCP_CWD, env, stdio: ["pipe", "pipe", "pipe"] });
    child = started;
    started.stdin.on("error", () => {});
    started.stderr.on("data", (chunk) => record(String(chunk)));
    createInterface({ input: started.stdout }).on("line", (line) => {
        /** @type {Message} */
        let message;
        try {
            message = JSON.parse(line);
        } catch {
            // Servers that log to stdout break the protocol for that line only.
            record(`[stdout] ${line}\n`);
            return;
        }
        if (message.method !== undefined) {
            if (message.id !== undefined) {
                send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "The client doesn't support this." } });
            }
            return;
        }
        const waiting = typeof message.id === "number" ? pending.get(message.id) : undefined;
        if (waiting && typeof message.id === "number") {
            pending.delete(message.id);
            waiting.resolve(message);
        }
    });
    started.on("exit", (code, signal) => {
        exits += 1;
        record(`\n[bridge] The server exited (${code ?? signal}).\n`);
        if (child === started) {
            child = undefined;
            initialized = undefined;
        }
        for (const [id, waiting] of pending) {
            pending.delete(id);
            waiting.reject(new Error(`The MCP server exited. Its last output:\n${tail.slice(-1_500)}`));
        }
    });
}

/**
 * @param {string} method
 * @param {unknown} params
 * @returns {Promise<Message>}
 */
function request(method, params) {
    if (!child) {
        start();
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`The MCP server didn't answer ${method} within ${REQUEST_TIMEOUT_MS / 1_000} seconds.`));
        }, REQUEST_TIMEOUT_MS);
        pending.set(id, {
            resolve: (message) => (clearTimeout(timer), resolve(message)),
            reject: (error) => (clearTimeout(timer), reject(error)),
        });
        send({ jsonrpc: "2.0", id, method, params });
    });
}

/**
 * Starts and initializes the server once. Later clients get the same result.
 * @param {unknown} [params]
 */
function initialize(params) {
    initialized ??= request("initialize", params ?? { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: CLIENT_INFO })
        .then((answer) => {
            if (answer.error) {
                throw new Error(`The MCP server refused to start a session: ${JSON.stringify(answer.error).slice(0, 500)}`);
            }
            send({ jsonrpc: "2.0", method: "notifications/initialized" });
            return answer.result;
        })
        .catch((error) => {
            initialized = undefined;
            throw error;
        });
    return initialized;
}

/**
 * Answers one message from the client, or returns undefined for notifications.
 * @param {Message} message
 * @returns {Promise<Message | undefined>}
 */
async function handle(message) {
    const { id, method, params } = message;
    if (method === undefined) {
        // An answer to a request the bridge already declined.
        return undefined;
    }
    if (id === undefined) {
        if (method !== "notifications/initialized" && child && initialized) {
            send(message);
        }
        return undefined;
    }
    try {
        if (method === "server/discover") {
            return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
        }
        if (method === "initialize") {
            return { jsonrpc: "2.0", id, result: await initialize(params) };
        }
        if (method === "ping") {
            return { jsonrpc: "2.0", id, result: {} };
        }
        await initialize();
        const answer = await request(method, params);
        return answer.error !== undefined ? { jsonrpc: "2.0", id, error: answer.error } : { jsonrpc: "2.0", id, result: answer.result };
    } catch (error) {
        return { jsonrpc: "2.0", id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
    }
}

/** @param {string | undefined} header */
function authorized(header) {
    const expected = Buffer.from(`Bearer ${MCP_TOKEN}`);
    const given = Buffer.from(header ?? "");
    return MCP_TOKEN.length > 0 && expected.length === given.length && timingSafeEqual(expected, given);
}

const server = createServer((req, res) => {
    /** @param {number} status @param {unknown} [body] @param {Record<string, string>} [headers] */
    const reply = (status, body, headers = {}) => {
        res.writeHead(status, body === undefined ? headers : { "content-type": "application/json", ...headers });
        res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const path = new URL(req.url ?? "/", "http://bridge").pathname;
    if (!authorized(req.headers.authorization)) {
        return reply(401, { error: "unauthorized" });
    }
    if (path === "/health") {
        // Starting includes the server's first answer, so a broken install shows up here.
        return void initialize().then(
            () => reply(200, { ready: true }),
            (error) => reply(503, { ready: false, error: error instanceof Error ? error.message : String(error), exits, log: tail.slice(-1_500) }),
        );
    }
    if (path !== "/mcp" && path !== "/") {
        return reply(404, { error: "not found" });
    }
    if (req.method !== "POST") {
        // No stream for messages from the server: the bridge has none to pass on.
        return reply(405, undefined, { allow: "POST" });
    }
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
            req.destroy();
        } else {
            chunks.push(chunk);
        }
    });
    req.on("end", async () => {
        /** @type {Message | Message[]} */
        let body;
        try {
            body = JSON.parse(Buffer.concat(chunks).toString());
        } catch {
            return reply(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        }
        const answers = (await Promise.all((Array.isArray(body) ? body : [body]).map(handle))).filter((answer) => answer !== undefined);
        if (answers.length === 0) {
            return reply(202);
        }
        reply(200, Array.isArray(body) ? answers : answers[0]);
    });
});

server.listen(Number(MCP_PORT), "0.0.0.0", () => {
    const address = server.address();
    console.log(`[bridge] listening on ${typeof address === "object" && address ? address.port : MCP_PORT}`);
    // Start right away, so that the first call doesn't wait for the server to start.
    initialize().catch(() => {});
});
