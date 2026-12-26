/**
 * A stdio MCP server for tests, as a package installed in a sandbox would be. Its counter shows whether calls
 * reach the same process. Like servers built on some SDKs, it exits on any request before `initialize`.
 */
import { createInterface } from "node:readline";

let initialized = false;
let count = 0;
const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
console.error(`test server started with TEST_PROXY=${process.env.TEST_PROXY ?? "none"}`);

createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize") {
        initialized = true;
        return send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "counter", version: "1" } } });
    }
    if (!initialized) {
        process.exit(1);
    }
    if (method === "tools/list") {
        return send({
            id,
            result: {
                tools: [
                    { name: "count", description: "Counts calls", inputSchema: { type: "object", properties: {} } },
                    { name: "proxy", description: "Tells the proxy it was given", inputSchema: { type: "object", properties: {} } },
                ],
            },
        });
    }
    if (method === "tools/call") {
        // Also asks the client for something, which the bridge must decline without getting stuck.
        send({ id: "server-1", method: "roots/list" });
        const text = params.name === "count" ? `Called ${++count} times` : process.env.TEST_PROXY ?? "none";
        return send({ id, result: { content: [{ type: "text", text }] } });
    }
    if (id !== undefined) {
        send({ id, error: { code: -32601, message: "Method not found" } });
    }
});
