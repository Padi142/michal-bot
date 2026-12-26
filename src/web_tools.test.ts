import { describe, expect, test } from "bun:test";
import { createFetchUrlTool, createWebSearchTool, htmlToText, parseDuckDuckGoHtml } from "./web_tools";

const toolOpts = { toolCallId: "t1", messages: [], context: {} };

describe("web_tools", () => {
    test("parseDuckDuckGoHtml unwraps uddg redirects and decodes entities", () => {
        const html = `
            <div class="result results_links results_links_deep web-result">
                <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fcheese%3Fa%3D1%26b%3D2&amp;rut=abc">
                    Best <b>Cheese</b> &amp; Wine
                </a>
                <a class="result__snippet">Fresh brie &mdash; rated #1 in Brno.</a>
            </div>
        `;
        expect(parseDuckDuckGoHtml(html)).toEqual([{
            title: "Best Cheese & Wine",
            url: "https://example.com/cheese?a=1&b=2",
            snippet: "Fresh brie — rated #1 in Brno.",
        }]);
    });

    test("htmlToText strips scripts, styles, and tags cleanly", () => {
        const html = `<html><head><title>Ignored</title><style>.x{color:red}</style></head><body><script>alert(1)</script><h1>Hello</h1><p>Cheese &amp; crackers</p></body></html>`;
        expect(htmlToText(html)).toBe("Hello\n\nCheese & crackers");
    });

    test("webSearch uses DuckDuckGo directly when EXA_API_KEY is absent", async () => {
        let exaCalled = false;
        const tool = createWebSearchTool({
            hasExaKey: () => false,
            exaExecute: async () => {
                exaCalled = true;
                return { provider: "exa" };
            },
            ddgSearch: async (query) => ({ provider: "duckduckgo", query, results: [] }),
        });

        const result = await tool.execute!({ query: "brno weather" }, toolOpts);
        expect(exaCalled).toBe(false);
        expect(result).toEqual({ provider: "duckduckgo", query: "brno weather", results: [] });
    });

    test("webSearch uses Exa when configured and falls back to DuckDuckGo on Exa error", async () => {
        const failingTool = createWebSearchTool({
            hasExaKey: () => true,
            exaExecute: async () => {
                throw new Error("402 Payment Required");
            },
            ddgSearch: async (query) => ({ provider: "duckduckgo", query, results: [{ title: "Fallback", url: "https://example.com", snippet: "ok" }] }),
        });
        expect(await failingTool.execute!({ query: "cheese" }, toolOpts)).toEqual({
            provider: "duckduckgo",
            query: "cheese",
            results: [{ title: "Fallback", url: "https://example.com", snippet: "ok" }],
        });

        const workingTool = createWebSearchTool({
            hasExaKey: () => true,
            exaExecute: async (query) => ({ provider: "exa", query }),
            ddgSearch: async () => {
                throw new Error("should not run");
            },
        });
        expect(await workingTool.execute!({ query: "cheese" }, toolOpts)).toEqual({ provider: "exa", query: "cheese" });
    });

    test("fetchUrl converts HTML to text, preserves JSON, and rejects non-HTTP schemes", async () => {
        const fetchTool = createFetchUrlTool({
            fetchImpl: async (input) => {
                const url = String(input);
                if (url.endsWith("/json")) {
                    return new Response(JSON.stringify({ ok: true }), {
                        status: 200,
                        headers: { "content-type": "application/json" },
                    });
                }
                return new Response("<html><body><h1>Hi</h1><p>World</p></body></html>", {
                    status: 200,
                    headers: { "content-type": "text/html; charset=utf-8" },
                });
            },
        });

        expect(await fetchTool.execute!({ url: "https://example.com/page", method: "GET", bodyEncoding: "text", raw: false }, toolOpts)).toMatchObject({
            status: 200,
            ok: true,
            body: "Hi\n\nWorld",
            truncated: false,
        });
        expect(await fetchTool.execute!({ url: "https://example.com/json", method: "GET", bodyEncoding: "text", raw: false }, toolOpts)).toMatchObject({
            status: 200,
            body: "{\"ok\":true}",
        });
        expect(await fetchTool.execute!({ url: "file:///etc/passwd", method: "GET", bodyEncoding: "text", raw: false }, toolOpts)).toEqual({
            error: "Unsupported protocol: file:. Only http: and https: are allowed.",
        });
    });

    test("fetchUrl sends text and base64 bodies on PUT and refuses bodies on GET", async () => {
        const sent: { method?: string; body: Uint8Array }[] = [];
        const fetchTool = createFetchUrlTool({
            fetchImpl: async (_input, init) => {
                sent.push({ method: init?.method, body: new Uint8Array(await new Response(init?.body).arrayBuffer()) });
                return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
            },
        });
        const url = "https://example.com/files/x";

        await fetchTool.execute!({ url, method: "PUT", body: "# Hi", bodyEncoding: "text", raw: false }, toolOpts);
        await fetchTool.execute!({ url, method: "PUT", body: "iVBO\nRw==", bodyEncoding: "base64", raw: false }, toolOpts);
        expect(sent.map(({ method, body }) => [method, [...body]])).toEqual([
            ["PUT", [...new TextEncoder().encode("# Hi")]],
            ["PUT", [0x89, 0x50, 0x4e, 0x47]],
        ]);

        expect(await fetchTool.execute!({ url, method: "PUT", body: "not base64!", bodyEncoding: "base64", raw: false }, toolOpts))
            .toEqual({ error: "body is not valid base64." });
        expect(await fetchTool.execute!({ url, method: "GET", body: "x", bodyEncoding: "text", raw: false }, toolOpts))
            .toEqual({ error: "GET requests can't have a body." });
        expect(sent).toHaveLength(2);
    });

    test("a read-only fetchUrl refuses methods that can change something", async () => {
        const sent: (string | undefined)[] = [];
        const fetchTool = createFetchUrlTool({
            readOnly: true,
            fetchImpl: async (_input, init) => {
                sent.push(init?.method);
                return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
            },
        });
        const url = "https://example.com/files/x";

        expect(await fetchTool.execute!({ url, method: "DELETE", bodyEncoding: "text", raw: false }, toolOpts))
            .toEqual({ error: "Only GET and HEAD requests are allowed here." });
        await fetchTool.execute!({ url, method: "GET", bodyEncoding: "text", raw: false }, toolOpts);
        expect(sent).toEqual(["GET"]);
    });
});
