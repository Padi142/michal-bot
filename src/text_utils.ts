export const TELEGRAM_MESSAGE_LIMIT = 4_096;

/** Splits text to fit Telegram's limit, preferring line breaks, then spaces. */
export function splitMessage(text: string, limit = TELEGRAM_MESSAGE_LIMIT): string[] {
    const chunks: string[] = [];
    let rest = text.trim() || "(empty message)";

    while (rest.length > limit) {
        const window = rest.slice(0, limit + 1);
        const breakAt = [window.lastIndexOf("\n"), window.lastIndexOf(" ")]
            .find((index) => index > limit / 2);
        let end = breakAt ?? limit;
        // Never cut an emoji (surrogate pair) in half.
        if (breakAt === undefined && /[\uD800-\uDBFF]/.test(rest[end - 1]!)) {
            end -= 1;
        }
        chunks.push(rest.slice(0, end));
        rest = rest.slice(end).trimStart();
    }

    if (rest) {
        chunks.push(rest);
    }
    return chunks;
}
