import { describe, expect, test } from "bun:test";
import { TelegramError } from "gramio";
import { sendFormatted, toRichHtml } from "./rich_text";

describe("toRichHtml", () => {
    test("keeps line breaks and structure", () => {
        expect(toRichHtml("## Fridge\nmilk\n**cheese**\n\n1. a\n2. b\n   - [x] c\n\n```ts\nlet a: Map<string>;\n\nlet b;\n```")).toBe(
            "<h2>Fridge</h2><p>milk<br><b>cheese</b></p>"
            + '<ol start="1"><li>a</li><li>b<ul><li><input type="checkbox" checked>c</li></ul></li></ol>'
            + '<pre><code class="language-ts">let a: Map&lt;string&gt;;\n\nlet b;</code></pre>',
        );
    });

    test("renders tables", () => {
        expect(toRichHtml("| a | b |\n|---|--:|\n| 1 | `2` |")).toBe(
            '<table bordered><tr><th>a</th><th align="right">b</th></tr>'
            + '<tr><td>1</td><td align="right"><code>2</code></td></tr></table>',
        );
    });

    test("closes unfinished Markdown", () => {
        expect(toRichHtml("**bold _both** `code\n\n```\nlet a")).toBe("<p><b>bold _both</b> `code</p><pre>let a</pre>");
    });

    test("never passes on HTML or loads an image", () => {
        const html = toRichHtml(
            '<tg-button type="callback_data" data="x">Tap</tg-button>\n\n![logo](https://evil.test/?q="secret)\n\n<img src="https://evil.test">',
        );
        expect(html).not.toMatch(/<(img|tg-button)/);
        expect(html).toContain('<a href="https://evil.test/?q=&quot;secret">logo</a>');
    });
});

describe("sendFormatted", () => {
    const rejection = new TelegramError(
        { ok: false, error_code: 400, description: "Bad Request: can't parse" },
        "sendRichMessage",
        { chat_id: 1, rich_message: {} },
    );

    test("sends only the rejected part of a long reply as plain text", async () => {
        const sent: string[] = [];
        const reply = `${"a".repeat(30_000)}\n**${"b".repeat(30_000)}**`;
        await sendFormatted(reply, {
            sendRich: async (html) => {
                if (html.includes("b")) throw rejection;
                sent.push(html);
            },
            sendPlain: async (text) => sent.push(text),
        });
        expect(sent).toEqual([`<p>${"a".repeat(30_000)}</p>`, `**${"b".repeat(30_000)}**`]);
    });

    test("doesn't resend when the connection was lost and the message may have arrived", async () => {
        const plain: string[] = [];
        const sending = sendFormatted("hi", {
            sendRich: () => Promise.reject(new TypeError("fetch failed")),
            sendPlain: async (text) => plain.push(text),
        });
        await expect(sending).rejects.toThrow("fetch failed");
        expect(plain).toEqual([]);
    });
});
