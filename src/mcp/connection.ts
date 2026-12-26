import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import {
    Client,
    ProtocolError,
    SSEClientTransport,
    StreamableHTTPClientTransport,
    type AuthProvider,
    type CallToolResult,
    type FetchLike,
    type Tool,
} from "@modelcontextprotocol/client";

const SET_UP_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 120_000;
/** In characters, about 8,000 tokens. */
const MAX_RESULT_LENGTH = 30_000;
const MAX_ERROR_LENGTH = 1_000;

export type McpTool = Pick<Tool, "name" | "title" | "description" | "inputSchema" | "annotations">;

/** Where a server was found, and how it talks: streamable HTTP, or the older SSE. */
export interface Endpoint {
    url: string;
    transport: "http" | "sse";
}

/** What gets the requests past the server's door. */
export interface Access {
    headers?: Record<string, string>;
    auth?: AuthProvider;
}

/**
 * An error whose message is safe to show and log. Others are not: Bun's network errors include the whole
 * link, and with it any key.
 */
export class McpError extends Error {
    /** `answered` means that something other than an MCP server may have replied, so another address could work. */
    constructor(message: string, readonly answered = false) {
        super(message);
    }
}

class NotAnMcpServer extends McpError {
    constructor(host: string) {
        super(
            `No MCP server answers at this link on ${host}. It is probably a web page, a code repository or a package. `
            + `Only hosted ("remote") MCP servers can be connected, not ones that are installed and run on a computer. `
            + `Look in the project's documentation for the address of a hosted version, which often ends in /mcp or /sse. `
            + `If there is none, read its README and run it in a sandbox with 'run' instead.`,
            true,
        );
    }
}

const privateAddresses = new BlockList();
for (const [network, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10], // Tailscale
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16],
] as const) {
    privateAddresses.addSubnet(network, prefix);
}
for (const [network, prefix] of [["::", 127], ["fc00::", 7], ["fe80::", 10]] as const) {
    privateAddresses.addSubnet(network, prefix, "ipv6");
}

/** Whether a host is on this machine, in a private network or in a tailnet, judging by its name alone. */
function isPrivateHost(hostname: string): boolean {
    const host = hostname.replace(/^\[|\]$|\.$/g, "");
    const version = isIP(host);
    return version
        ? privateAddresses.check(host, version === 6 ? "ipv6" : "ipv4")
        // Names without a dot only exist in private networks, such as those of other containers.
        : !host.includes(".") || /\.(localhost|local|internal|ts\.net)$/.test(host);
}

/** Reads the link to a server. Throws if it can't be one. */
export function parseLink(link: string): URL {
    const url = URL.parse(link.trim());
    if (!url || !["https:", "http:"].includes(url.protocol)) {
        throw new McpError(
            "That isn't a link to a hosted MCP server, which starts with https://. "
            + "Packages and commands that run on a computer can't be connected as a link, but 'run' can run them in a sandbox.",
        );
    }
    if (url.protocol === "http:" && !isPrivateHost(url.hostname)) {
        throw new McpError("A server on the internet needs a link that starts with https://. Try the same link with https.");
    }
    url.hash = "";
    return url;
}

/** Some services put a key into the path: a long part with digits in it. */
export const PATH_KEY = /(?=[^/]*\d)[^/]{16,}/g;

/** A link without anything that could be a key. */
export const describeLink = ({ host, pathname }: URL) => `${host}${pathname.replace(PATH_KEY, "…")}`;

/**
 * A server decides which addresses the bot contacts for a sign-in. One on the internet must not use that to
 * reach the owner's private network. DNS can't be switched after the check, because the private machine
 * would need a certificate for that name.
 */
export function guardFetch(server: URL, fetch: FetchLike, signal: AbortSignal): FetchLike {
    return async (input, init) => {
        const url = new URL(input);
        if (url.origin !== server.origin && !isPrivateHost(server.hostname)) {
            const allowed = url.protocol === "https:"
                && !isPrivateHost(url.hostname)
                && (await lookup(url.hostname, { all: true })).every(({ address }) => !isPrivateHost(address));
            if (!allowed) {
                throw new McpError(`${server.host} pointed to an address that is private or not secure, so it was not contacted.`);
            }
        }
        return fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
    };
}

/** Explains an HTTP answer that wasn't MCP. */
function describeAnswer(host: string, { status, headers }: Response, requested: URL): McpError {
    const location = status >= 300 && status < 400 && headers.get("location");
    const target = location && URL.parse(location, requested.href);
    if (target) {
        return new McpError(`${host} redirects to ${describeLink(target)}. If that is the MCP server, add its link there instead.`, true);
    }
    // Web sites also refuse bots this way, but with a page.
    if ((status === 401 || status === 403) && !headers.get("content-type")?.includes("text/html")) {
        return new McpError(`${host} refused access (HTTP ${status}). It may need an API token, or the one it has is wrong or no longer valid.`, true);
    }
    if (status === 429 || status >= 500) {
        return new McpError(`${host} can't answer right now (HTTP ${status}). Try again later.`, true);
    }
    return new NotAnMcpServer(host);
}

interface ConnectionOptions {
    fetch: FetchLike;
    abortSignal?: AbortSignal;
}

interface CallOptions extends ConnectionOptions {
    /** In characters. Longer results are cut off. */
    maxLength?: number;
}

/** Connects, does one thing and disconnects. Only throws errors that are safe to show. */
async function withClient<T>(
    endpoint: Endpoint,
    { headers, auth }: Access,
    { fetch, abortSignal, timeoutMs }: ConnectionOptions & { timeoutMs: number },
    use: (client: Client, signal: AbortSignal) => Promise<T>,
): Promise<T> {
    const url = new URL(endpoint.url);
    const isHttp = endpoint.transport === "http";
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = abortSignal ? AbortSignal.any([abortSignal, deadline]) : deadline;
    const guardedFetch = guardFetch(url, fetch, signal);
    let answer: Response | undefined;

    const options = {
        authProvider: auth,
        requestInit: { headers },
        fetch: async (input: string | URL, init?: RequestInit) => {
            // A key is only for the server that the owner gave it for, whatever address the server names.
            if (headers && new URL(input).origin !== url.origin) {
                throw new McpError(`${url.host} pointed to another address, which must not get its key.`);
            }
            const response = await guardedFetch(input, headers ? { ...init, redirect: "manual" } : init);
            // Streamable HTTP also opens an optional stream with GET, which says nothing about the request.
            if (!isHttp || init?.method === "POST") {
                answer = response;
            }
            return response;
        },
    };
    const transport = isHttp ? new StreamableHTTPClientTransport(url, options) : new SSEClientTransport(url, options);
    const client = new Client({ name: "personal-assistant", version: "1.0.0" }, {
        // The default logs to the console, including texts from the server.
        logger: {},
        // Finds out whether the server speaks the stateless protocol from 2026. SSE servers never do.
        versionNegotiation: { mode: isHttp ? "auto" : "legacy" },
    });

    try {
        signal.throwIfAborted();
        return await Promise.race([
            client.connect(transport, { signal, timeout: timeoutMs }).then(() => use(client, signal)),
            // Renewing a sign-in goes on without this call, so don't wait for it.
            new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
        ]);
    } catch (error) {
        if (error instanceof McpError) {
            throw error;
        }
        if (abortSignal?.aborted) {
            throw new McpError("Stopped before the server answered.");
        }
        if (deadline.aborted) {
            throw new McpError(`${url.host} didn't answer within ${timeoutMs / 1_000} seconds.`);
        }
        if (error instanceof ProtocolError) {
            throw new McpError(`${url.host} reported an error: ${error.message.slice(0, MAX_ERROR_LENGTH)}`);
        }
        throw answer
            ? describeAnswer(url.host, answer, url)
            : new McpError(`Could not connect to ${url.host}. Check the address, or try again later.`);
    } finally {
        // Nobody needs to wait for the goodbye.
        const ended = transport instanceof StreamableHTTPClientTransport ? transport.terminateSession() : Promise.resolve();
        void ended.catch(() => {}).then(() => client.close()).catch(() => {});
    }
}

/** Finds the server behind a link and reads its tools. */
export async function findServer(
    link: URL,
    access: Access,
    options: ConnectionOptions,
): Promise<{ endpoint: Endpoint; tools: McpTool[] }> {
    // Without a path, the server is usually at /mcp.
    const addresses = link.pathname === "/" ? [new URL(`/mcp${link.search}`, link), link] : [link];
    const endpoints = addresses.flatMap(({ href }): Endpoint[] => [
        { url: href, transport: "http" },
        { url: href, transport: "sse" },
    ]);

    let failure: McpError = new NotAnMcpServer(link.host);
    for (const endpoint of endpoints) {
        try {
            const { tools } = await withClient(endpoint, access, { ...options, timeoutMs: SET_UP_TIMEOUT_MS },
                (client, signal) => client.listTools(undefined, { signal }));
            if (tools.length === 0) {
                throw new McpError(`${link.host} is an MCP server, but it has no tools to offer.`);
            }
            return {
                endpoint,
                tools: tools.map(({ name, title, description, inputSchema, annotations }) =>
                    ({ name, title, description, inputSchema, annotations })),
            };
        } catch (error) {
            if (!(error instanceof McpError && error.answered)) {
                throw error;
            }
            // Keep the first answer that says more than "not here".
            if (failure instanceof NotAnMcpServer) {
                failure = error;
            }
        }
    }
    throw failure;
}

/** Text goes to the model as it is. Anything binary is only named, because it would fill the context. */
function describeContent(part: CallToolResult["content"][number]): string {
    switch (part.type) {
        case "text":
            return part.text;
        case "image":
        case "audio":
            return `[${part.type}, ${part.mimeType}, not shown]`;
        case "resource_link":
            return `[${part.name}: ${part.uri}]`;
        case "resource":
            return "text" in part.resource
                ? part.resource.text
                : `[file ${part.resource.uri}, ${part.resource.mimeType ?? "unknown type"}, not shown]`;
    }
}

/** Calls a tool and returns its result as text. */
export function callTool(
    endpoint: Endpoint,
    tool: McpTool,
    input: Record<string, unknown>,
    access: Access,
    { maxLength = MAX_RESULT_LENGTH, ...options }: CallOptions,
): Promise<{ text: string; failed: boolean }> {
    return withClient(endpoint, access, { ...options, timeoutMs: CALL_TIMEOUT_MS }, async (client, signal) => {
        const { content, structuredContent, isError } = await client.callTool(
            { name: tool.name, arguments: input },
            { signal, timeout: CALL_TIMEOUT_MS, toolDefinition: tool },
        );
        // Servers that send structured content repeat it as text, except for a few that leave the text out.
        const text = content.map(describeContent).join("\n") || JSON.stringify(structuredContent) || "(empty result)";
        return {
            text: text.length > maxLength
                ? `${text.slice(0, maxLength)}\n[Cut off here, ${text.length - maxLength} characters are missing. Ask for less at once to see them.]`
                : text,
            failed: isError === true,
        };
    });
}
