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

    // Not only the ones inside: a control elsewhere can belong to a form too.
    const formControls = form
        ? [...(form.getRootNode() as ParentNode).querySelectorAll("input, textarea, select, button")]
            .filter((candidate) => "form" in candidate && candidate.form === form)
        : [];
    const typeOf = (candidate: Element) => "type" in candidate ? String(candidate.type) : "";
    const isSubmit = (candidate: Element) => ["submit", "image"].includes(typeOf(candidate));
    const fields = formControls.filter((candidate) => candidate.tagName !== "BUTTON");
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
    const readLabel = (label: Element) => {
        const copy = label.cloneNode(true) as Element;
        // A label around a dropdown would name all of its options.
        copy.querySelectorAll("select, textarea, script, style").forEach((inner) => inner.remove());
        return copy.textContent;
    };
    const namesOf = (named: Element) => [...new Set([
        named instanceof HTMLElement && !(named instanceof HTMLSelectElement) ? named.innerText : "",
        ["submit", "button", "reset"].includes(typeOf(named)) ? named.getAttribute("value") : "",
        ...("labels" in named && named.labels instanceof NodeList ? [...named.labels].map((label) => readLabel(label as Element)) : []),
        ...["aria-label", "placeholder", "title", "alt"].map((name) => named.getAttribute(name)),
        named.querySelector("img[alt]")?.getAttribute("alt"),
    ].map((name) => name?.replace(/\s+/g, " ").trim() ?? "").filter(Boolean))];
    const names = namesOf(control);
    const readField = (field: Element) => ({
        type: typeOf(field),
        names: namesOf(field),
        hint: [field.id, field.getAttribute("name")].filter(Boolean).join(" "),
        isSensitive: isSensitive(field),
    });

    // Most date pickers are tables of buttons, one for each day of a month.
    const grid = control.closest("[role=grid], table");
    const days = new Set([...grid?.querySelectorAll("[role=gridcell], td") ?? []]
        .map((cell) => /^\d{1,2}(?!\d)/.exec(cell.textContent?.trim() ?? "")?.[0]));
    days.delete(undefined);

    const submits = form !== null && (type === "submit" || type === "image");
    const page = document.URL.split("#")[0];
    return {
        address: document.URL,
        label: [...new Set([...names, fields.includes(control) ? control.getAttribute("name") : ""])].filter(Boolean).join(" / "),
        names,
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
        isButton: control.tagName === "BUTTON" || control.getAttribute("role") === "button" || type === "button",
        isCalendarCell: days.size >= 28 && control.matches("button, [role=button], [role=gridcell], td"),
        /** Changing it can already send the form. */
        sendsOnChange: ["onchange", "oninput"].some((name) => /submit/i.test(control.getAttribute(name) ?? "")),
        field: control.matches("input, textarea, select") ? readField(control) : undefined,
        form: form ? {
            isGet: form.method === "get"
                && !formControls.some((part) => part.hasAttribute("formaction") || part.hasAttribute("formmethod")),
            fields: fields.filter((field) => typeOf(field) !== "hidden" && !isSubmit(field)).map(readField),
            buttons: formControls.filter(isSubmit).map(namesOf),
        } : undefined,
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
