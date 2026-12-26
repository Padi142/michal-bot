import { webSearch as createExaWebSearch } from "@exalabs/ai-sdk";
import { tool, type ToolExecutionOptions } from "ai";
import { z } from "zod";

const USER_AGENT = "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const SEARCH_TIMEOUT_MS = 12_000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_FETCH_CHARS = 16_000;
const MAX_SEARCH_RESULTS = 6;

export interface SearchResult {
    title: string;
    url: string;
    snippet: string;
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

const NAMED_ENTITIES: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: "\"",
    apos: "'",
    nbsp: " ",
    ndash: "–",
    mdash: "—",
    hellip: "…",
};

/** Decodes common HTML entities and numeric character references. */
export function decodeHtmlEntities(text: string): string {
    return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
        if (entity.startsWith("#x") || entity.startsWith("#X")) {
            const code = Number.parseInt(entity.slice(2), 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        }
        if (entity.startsWith("#")) {
            const code = Number.parseInt(entity.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        }
        return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
    });
}

/** Strips scripts, styles and HTML tags to produce compact readable text. */
export function htmlToText(html: string): string {
    return decodeHtmlEntities(
        html
            .replace(/<(script|style|noscript|svg|head)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
            .replace(/<\/?(br|p|div|li|tr|h[1-6]|section|article|header|footer|blockquote|pre)\b[^>]*>/gi, "\n")
            .replace(/<[^>]+>/g, " "),
    )
        .replace(/[ \t\f\v]+/g, " ")
        .replace(/\n[ \t]+/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/** Unwraps DuckDuckGo redirect links (`//duckduckgo.com/l/?uddg=...`) into the target URL. */
function unwrapDuckDuckGoUrl(href: string): string {
    const decoded = decodeHtmlEntities(href).trim();
    const absolute = decoded.startsWith("//") ? `https:${decoded}` : decoded;
    try {
        const parsed = new URL(absolute);
        const target = parsed.searchParams.get("uddg");
        return target || absolute;
    } catch {
        return absolute;
    }
}

/** Extracts search results from DuckDuckGo's HTML endpoint. */
export function parseDuckDuckGoHtml(html: string, maxResults = MAX_SEARCH_RESULTS): SearchResult[] {
    const results: SearchResult[] = [];
    const blocks = html.split(/class="result\s+results_links/i).slice(1);
    for (const block of blocks) {
        const linkMatch = block.match(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
        if (!linkMatch) {
            continue;
        }
        const url = unwrapDuckDuckGoUrl(linkMatch[1]!);
        const title = htmlToText(linkMatch[2]!);
        const snippetMatch = block.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i);
        const snippet = snippetMatch ? htmlToText(snippetMatch[1]!) : "";
        if (title && url) {
            results.push({ title, url, snippet });
        }
        if (results.length >= maxResults) {
            break;
        }
    }
    return results;
}

function combinedSignal(timeoutMs: number, abortSignal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs);
    return abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
}

/** Free, keyless web search via DuckDuckGo's HTML endpoint. */
export async function searchDuckDuckGo(
    query: string,
    { maxResults = MAX_SEARCH_RESULTS, fetchImpl = fetch, abortSignal }: {
        maxResults?: number;
        fetchImpl?: FetchLike;
        abortSignal?: AbortSignal;
    } = {},
): Promise<{ provider: "duckduckgo"; query: string; results: SearchResult[] }> {
    const response = await fetchImpl(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
        headers: { "user-agent": USER_AGENT, accept: "text/html" },
        signal: combinedSignal(SEARCH_TIMEOUT_MS, abortSignal),
    });
    if (!response.ok) {
        throw new Error(`DuckDuckGo search returned HTTP ${response.status}.`);
    }
    const html = await response.text();
    if (/anomaly-modal|bot-detect/i.test(html) && !html.includes("result__a")) {
        throw new Error("DuckDuckGo temporarily rate-limited the search request.");
    }
    return { provider: "duckduckgo", query, results: parseDuckDuckGoHtml(html, maxResults) };
}

interface WebSearchToolOptions {
    hasExaKey?: () => boolean;
    exaExecute?: (query: string, options: ToolExecutionOptions<unknown>) => Promise<unknown>;
    ddgSearch?: (query: string, abortSignal?: AbortSignal) => Promise<unknown>;
}

/**
 * Web search tool that uses Exa when EXA_API_KEY is configured and automatically falls back
 * to free DuckDuckGo search if the key is missing or Exa fails (e.g. out of credits).
 */
export function createWebSearchTool({
    hasExaKey = () => Boolean(Bun.env.EXA_API_KEY?.trim()),
    exaExecute,
    ddgSearch = (query, abortSignal) => searchDuckDuckGo(query, { abortSignal }),
}: WebSearchToolOptions = {}) {
    let cachedExa: ReturnType<typeof createExaWebSearch> | undefined;
    const runExa = exaExecute ?? (async (query: string, options: ToolExecutionOptions<unknown>) => {
        cachedExa ??= createExaWebSearch();
        if (!cachedExa.execute) {
            throw new Error("Exa webSearch tool has no execute handler.");
        }
        return cachedExa.execute({ query }, options);
    });

    return tool({
        description: "Search the web for current information, news, docs, or answers. Uses Exa when configured and falls back to DuckDuckGo automatically.",
        inputSchema: z.object({
            query: z.string().min(1).describe("The search query."),
        }),
        execute: async ({ query }, options) => {
            if (hasExaKey()) {
                try {
                    return await runExa(query, options);
                } catch (error) {
                    console.error("Exa webSearch failed, falling back to DuckDuckGo:", error instanceof Error ? error.message : error);
                }
            }
            try {
                return await ddgSearch(query, options.abortSignal);
            } catch (error) {
                console.error("Error in webSearch tool:", error);
                return { error: error instanceof Error ? error.message : String(error) };
            }
        },
    });
}

const fetchUrlInput = z.object({
    url: z.string().url().describe("The http:// or https:// URL to fetch."),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]).default("GET").describe("HTTP method."),
    headers: z.record(z.string(), z.string()).optional().describe("Optional HTTP request headers."),
    body: z.string().optional().describe("Optional request body. Not allowed with GET or HEAD."),
    bodyEncoding: z.enum(["text", "base64"]).default("text").describe("Use 'base64' to send binary data (images, PDFs, archives): the body is decoded from base64 and sent as raw bytes."),
    raw: z.boolean().default(false).describe("Return raw response text instead of converting HTML to plain text."),
});

const BASE64 = /^[A-Za-z0-9+/_-]*={0,2}$/;

/** Turns the tool's body into what fetch sends, or an error message the model can act on. */
function encodeBody({ method, body, bodyEncoding }: z.infer<typeof fetchUrlInput>): Pick<RequestInit, "body"> | { error: string } {
    if (body === undefined) return {};
    if (method === "GET" || method === "HEAD") return { error: `${method} requests can't have a body.` };
    if (bodyEncoding === "text") return { body };
    const compact = body.replace(/\s/g, "");
    if (!BASE64.test(compact)) return { error: "body is not valid base64." };
    return { body: Buffer.from(compact, "base64") };
}

/** Curl-like HTTP(S) fetch tool that works without E2B or external API keys. */
/** `readOnly` allows only GET and HEAD, for runs that must not change anything. */
export function createFetchUrlTool({ fetchImpl = fetch, readOnly = false }: { fetchImpl?: FetchLike; readOnly?: boolean } = {}) {
    return tool({
        description: readOnly
            ? "Make an HTTP or HTTPS GET or HEAD request (like curl). Converts HTML pages to readable plain text by default and returns JSON or plain text as-is."
            : "Make an HTTP or HTTPS request (like curl). Supports GET, POST, PUT, PATCH, DELETE and HEAD, with text or base64 (binary) bodies, so it can upload files to APIs. Converts HTML pages to readable plain text by default and returns JSON or plain text as-is. Prefer this over runCode for simple web requests.",
        inputSchema: fetchUrlInput,
        execute: async (input, { abortSignal }) => {
            const { url, method, headers, raw } = input;
            if (readOnly && method !== "GET" && method !== "HEAD") {
                return { error: "Only GET and HEAD requests are allowed here." };
            }
            try {
                const parsed = new URL(url);
                if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
                    return { error: `Unsupported protocol: ${parsed.protocol}. Only http: and https: are allowed.` };
                }
                const encoded = encodeBody(input);
                if ("error" in encoded) return encoded;

                const response = await fetchImpl(parsed.href, {
                    method,
                    headers: { "user-agent": USER_AGENT, ...headers },
                    ...encoded,
                    signal: combinedSignal(FETCH_TIMEOUT_MS, abortSignal),
                });

                const contentType = response.headers.get("content-type") ?? "";
                if (method === "HEAD") {
                    return {
                        status: response.status,
                        ok: response.ok,
                        url: response.url || parsed.href,
                        contentType,
                    };
                }

                const rawText = await response.text();
                const text = !raw && contentType.toLowerCase().includes("text/html")
                    ? htmlToText(rawText)
                    : rawText;
                const truncated = text.length > MAX_FETCH_CHARS;

                return {
                    status: response.status,
                    ok: response.ok,
                    url: response.url || parsed.href,
                    contentType,
                    truncated,
                    body: truncated ? `${text.slice(0, MAX_FETCH_CHARS)}\n…[truncated]` : text,
                };
            } catch (error) {
                console.error("Error in fetchUrl tool:", error);
                return { error: error instanceof Error ? error.message : String(error) };
            }
        },
    });
}
