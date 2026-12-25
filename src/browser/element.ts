/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { errors, type Locator } from "playwright-core";
import { BrowserError } from "./sessions";

/** The element is either there or it isn't, so there is nothing to wait for. */
const LOOKUP_MS = 2_000;
const MAX_LABEL_LENGTH = 300;
const MAX_ADDRESS_LENGTH = 500;

/**
 * Reads what the approval rules need to know about an element. Runs in the page, but in Playwright's
 * isolated world, where the page's own scripts can't interfere. The page still decides what its HTML says.
 */
function readElement(element: Element) {
    // A click also reaches everything around the element, so the closest control is what counts.
    const control = element.closest(
        "a[href], button, input, select, textarea, summary, label, [role=button], [role=tab], [role=checkbox], [role=switch], [role=menuitem], [role=option], [onclick]",
    ) ?? element;
    const form = "form" in control && control.form instanceof HTMLFormElement ? control.form : control.closest("form");
    const isLink = control instanceof HTMLAnchorElement;
    const type = control instanceof HTMLInputElement || control instanceof HTMLButtonElement ? control.type : "";
    const isSensitive = (field: Element) =>
        field.matches("input[type=password], input[type=email], input[type=tel], input[type=file]")
        || /password|one-time-code|username|email|tel|cc-|name|address|postal|bday/i.test(field.getAttribute("autocomplete") ?? "");

    const fields = form ? [...form.querySelectorAll("input, textarea, select")] : [];
    const isSearchField = (field: Element) =>
        field.matches("input[type=search], [role=searchbox]") || /^(q|query|search)$/i.test(field.getAttribute("name") ?? "");
    // The GET method alone proves nothing: "Unsubscribe" can be a GET form too.
    const isSearch = (isSearchField(control) || control.closest("search, [role=search]") !== null || fields.some(isSearchField))
        && (form === null || form.method === "get")
        && !control.hasAttribute("formaction")
        && !control.hasAttribute("formmethod")
        && !isSensitive(control)
        && !fields.some(isSensitive);

    // What the owner would see comes first. A hidden label must not replace it, only add to it.
    const labels = "labels" in control && control.labels instanceof NodeList
        ? [...control.labels].map((label) => label.textContent)
        : [];
    const names = [
        control instanceof HTMLElement && !(control instanceof HTMLSelectElement) ? control.innerText : "",
        ["submit", "button", "reset"].includes(type) ? control.getAttribute("value") : "",
        ...labels,
        ...["aria-label", "placeholder", "title", "alt"].map((name) => control.getAttribute(name)),
        control.querySelector("img[alt]")?.getAttribute("alt"),
        fields.includes(control) ? control.getAttribute("name") : "",
    ].map((name) => name?.replace(/\s+/g, " ").trim()).filter(Boolean);

    const submits = form !== null && (type === "submit" || type === "image");
    const page = document.URL.split("#")[0];
    return {
        address: document.URL,
        label: [...new Set(names)].join(" / "),
        kind: [control.tagName.toLowerCase(), type, control.getAttribute("role")].filter(Boolean).join(" "),
        /** Opens another web page and does nothing else, as far as the HTML tells. */
        opensPage: isLink
            && /^https?:$/.test(control.protocol)
            && control.href.split("#")[0] !== page
            && !control.hasAttribute("download")
            && !control.hasAttribute("onclick")
            && (control.getAttribute("role") ?? "link") === "link"
            && control.querySelector("button, input, select, textarea, [role=button], [onclick]") === null,
        /** Only shows or hides something on the page. */
        reveals: !submits && !isLink && (
            control.tagName === "SUMMARY"
            || control.getAttribute("role") === "tab"
            || (control.tagName === "BUTTON" && (control.hasAttribute("aria-expanded") || control.hasAttribute("aria-haspopup")))
        ),
        isTextField: control.matches("textarea, input:not([type=button], [type=submit], [type=image], [type=reset], [type=checkbox], [type=radio], [type=file])"),
        isSearch,
        submits,
        isSensitive: isSensitive(control),
        isPassword: type === "password",
        link: isLink ? control.href : undefined,
        formAction: form && !isLink ? form.action : undefined,
    };
}

const shorten = (text: string, length: number) => text.length > length ? `${text.slice(0, length)}…` : text;

/** Quotes text from a page, so that it can't pass for a line of the approval message. */
export const quote = (text: string, length = MAX_LABEL_LENGTH) => JSON.stringify(shorten(text, length));

export type ElementInfo = Awaited<ReturnType<typeof inspectElement>>;

export async function inspectElement(target: Locator) {
    // Not with `ariaSnapshot`, which would make the refs of the model's snapshot invalid.
    const info = await target.evaluate(readElement, undefined, { timeout: LOOKUP_MS }).catch((error: unknown) => {
        if (error instanceof errors.TimeoutError) {
            throw new BrowserError("There is no element with this ref anymore. Take a new snapshot.");
        }
        throw error;
    });
    return {
        ...info,
        /** Names the element in full for the owner, always the same way for the same element. */
        summary: [
            `${quote(info.label || "(no label)")} (${quote(info.kind, 60)})`,
            info.link && `leads to ${quote(info.link, MAX_ADDRESS_LENGTH)}`,
            info.formAction && `in a form for ${quote(info.formAction, MAX_ADDRESS_LENGTH)}`,
        ].filter(Boolean).join(", "),
    };
}
