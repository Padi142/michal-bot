import { TelegramError } from "gramio";
import { splitMessage } from "./text_utils";

export const RICH_MESSAGE_LIMIT = 32_768;

/** Stands in for line breaks inside code while the ones outside it become <br>. */
const CODE_LINE_BREAK = "\0";

const link = (content: string, url: string) => `<a href="${Bun.escapeHTML(url)}">${content}</a>`;
const cell = (tag: "th" | "td") => (content: string, meta?: { align?: string }) =>
    `<${tag}${meta?.align ? ` align="${meta.align}"` : ""}>${content}</${tag}>`;

/**
 * Renders Markdown as Telegram's rich HTML. Telegram can parse Markdown itself, but it also accepts
 * HTML in it, so text the model copied from a web page could add buttons or images, which Telegram
 * loads without a tap. Here HTML stays text, images become links, and the tags always match up.
 */
export function toRichHtml(markdown: string): string {
    return Bun.markdown.render(markdown, {
        text: (content) => Bun.escapeHTML(content),
        strong: (content) => `<b>${content}</b>`,
        emphasis: (content) => `<i>${content}</i>`,
        strikethrough: (content) => `<s>${content}</s>`,
        codespan: (content) => `<code>${content}</code>`,
        link: (content, { href }) => link(content, href),
        image: (content, { src }) => link(content || Bun.escapeHTML(src), src),
        heading: (content, { level }) => `<h${level}>${content}</h${level}>`,
        paragraph: (content) => `<p>${content}</p>`,
        blockquote: (content) => `<blockquote>${content}</blockquote>`,
        hr: () => "<hr/>",
        code: (content, meta) => {
            const code = content.trimEnd().replaceAll("\n", CODE_LINE_BREAK);
            return meta?.language
                ? `<pre><code class="language-${Bun.escapeHTML(meta.language)}">${code}</code></pre>`
                : `<pre>${code}</pre>`;
        },
        list: (content, { ordered, start }) => ordered
            ? `<ol start="${start ?? 1}">${content}</ol>`
            : `<ul>${content}</ul>`,
        listItem: (content, { checked }) => {
            const checkbox = checked === undefined ? "" : `<input type="checkbox"${checked ? " checked" : ""}>`;
            return `<li>${checkbox}${content}</li>`;
        },
        table: (content) => `<table bordered>${content}</table>`,
        tr: (content) => `<tr>${content}</tr>`,
        th: cell("th"),
        td: cell("td"),
    }, { noHtmlBlocks: true, noHtmlSpans: true })
        .replaceAll("\n", "<br>")
        .replaceAll(CODE_LINE_BREAK, "\n");
}

interface FormattedSender {
    sendRich(html: string): Promise<unknown>;
    sendPlain(text: string): Promise<unknown>;
}

/** Sends Markdown of any length. Whatever can't be sent formatted goes out as plain text instead. */
export async function sendFormatted(markdown: string, { sendRich, sendPlain }: FormattedSender): Promise<void> {
    for (const chunk of splitMessage(markdown, RICH_MESSAGE_LIMIT)) {
        let html: string;
        try {
            html = toRichHtml(chunk);
        } catch (error) {
            // Bun may still change its Markdown API.
            console.error("Could not render Markdown:", error);
            await sendPlain(chunk);
            continue;
        }

        try {
            await sendRich(html);
        } catch (error) {
            // Only a refusal proves nothing arrived. After a lost connection, resending could duplicate the reply.
            if (!(error instanceof TelegramError)) {
                throw error;
            }
            console.error("Telegram rejected the formatted message:", error.message);
            await sendPlain(chunk);
        }
    }
}
