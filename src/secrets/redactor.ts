/** Anything shorter can't be told apart from ordinary text, so such values are refused. */
export const MIN_SECRET_LENGTH = 4;

/** Shorter ones, such as "anna", also turn up across the words of ordinary texts. */
const MIN_SPREAD_LENGTH = 6;
/** What this bot puts where it shortens a text. */
const CUT_MARKS = /(…|\n\[Cut off here)/;
const HIDDEN = "[hidden]";
const WITHHELD = "[Not shown, because it seems to contain something private]";

/** The part of a value's Base64 that stays the same inside of a longer text, as in "user:password". */
function innerBase64(bytes: Buffer, offset: number): string {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    return encoded.slice(Math.ceil(offset * 8 / 6), Math.floor((offset + bytes.length) * 8 / 6));
}

/** The usual ways in which a website or service repeats a value. */
function listForms(value: string): string[] {
    const bytes = Buffer.from(value);
    const base64 = [0, 1, 2].map((offset) => innerBase64(bytes, offset));
    const escapedHtml = Bun.escapeHTML(value);
    return [
        value,
        encodeURIComponent(value),
        new URLSearchParams({ v: value }).toString().slice(2),
        JSON.stringify(value).slice(1, -1),
        escapedHtml,
        escapedHtml.replaceAll("&#x27;", "&#39;"),
        bytes.toString("hex"),
        ...base64,
        ...base64.map((text) => text.replaceAll("+", "-").replaceAll("/", "_")),
    ].filter(({ length }) => length >= MIN_SECRET_LENGTH);
}

const compact = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * Keeps values out of texts. It knows the usual encodings, and withholds a text altogether if a value is
 * still in it with other characters in between. Someone who has the value and wants to smuggle it through
 * can always find another encoding, so this protects from careless services, not from hostile ones.
 */
export function createRedactor() {
    const values = new Set<string>();
    let pattern: RegExp | undefined;

    function add(...added: string[]) {
        added.forEach((value) => values.add(value));
        const forms = [...new Set([...values].flatMap(listForms))].sort((a, b) => b.length - a.length);
        pattern = forms.length > 0 ? new RegExp(forms.map(RegExp.escape).join("|"), "gi") : undefined;
    }

    /** Tells whether a value is in a text, also with other characters in between. */
    function isIn(text: string): boolean {
        const rest = compact(text);
        return (pattern !== undefined && text.search(pattern) >= 0)
            || [...values].map(compact).some((value) => value.length >= MIN_SPREAD_LENGTH && rest.includes(value));
    }

    /** Hides the start of a value where a text was shortened in the middle of it. */
    function hideCut(text: string): string {
        return text.split(CUT_MARKS).map((part, index, parts) => {
            if (index === parts.length - 1 || CUT_MARKS.test(part)) {
                return part;
            }
            const lower = part.toLowerCase();
            const cut = Math.max(0, ...[...values].flatMap(listForms).map((form) => {
                for (let length = Math.min(form.length, part.length); length >= MIN_SECRET_LENGTH; length -= 1) {
                    if (lower.endsWith(form.slice(0, length).toLowerCase())) {
                        return length;
                    }
                }
                return 0;
            }));
            return cut > 0 ? part.slice(0, -cut) + HIDDEN : part;
        }).join("");
    }

    /** Pass the whole text where possible. If it was shortened before, it has to end in one of the `CUT_MARKS`. */
    function hide(text: string): string {
        if (!pattern) {
            return text;
        }
        const hidden = hideCut(text.replace(pattern, HIDDEN));
        return isIn(hidden) ? WITHHELD : hidden;
    }

    return { add, isIn, hide, isEmpty: () => values.size === 0 };
}

export type Redactor = ReturnType<typeof createRedactor>;
