/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { tool, type InferToolInput } from "ai";
import type { ElementHandle, Page } from "playwright-core";
import { z } from "zod";
import type { SecretField, SecretRequests, SecretSpec } from "../secrets/requests";
import { inspectElement, quote } from "./element";
import { BrowserError, type BrowserSessions, type Session } from "./sessions";

const LOOKUP_MS = 2_000;

const input = z.object({
    session: z.string().describe("The ID of the browser session, as returned by browserNavigate."),
    fields: z.array(z.object({
        ref: z.string().regex(/^(f\d+)?e\d+$/).describe("The field's ref from the latest snapshot, such as e12."),
        isOneTimeCode: z.boolean().default(false).describe("For a code from an app, SMS or email that only works once."),
    })).min(1).max(5).describe("All private fields of one form, such as the username and the password."),
    submit: z.boolean().default(false).describe("Press Enter in the last field afterwards, which usually signs in."),
    purpose: z.string().trim().min(1).max(200).describe("Why it is needed, in the owner's language. They see it on the form."),
});

type Input = z.infer<typeof input>;

/** What the page says about a field and its form. The page can lie here, but never about its address. */
function readField(element: Element) {
    const form = "form" in element && element.form instanceof HTMLFormElement ? element.form : null;
    const buttons = form ? [...document.querySelectorAll("button, input[type=submit], input[type=image]")]
        .filter((button) => "form" in button && button.form === form) : [];
    const targets = form ? [form.getAttribute("action") ?? "", ...buttons.map((button) => button.getAttribute("formaction") ?? "")] : [];
    return {
        isTextField: element.matches("textarea, input:not([type=button], [type=submit], [type=image], [type=reset], [type=checkbox], [type=radio], [type=file], [type=hidden], [type=range], [type=color])"),
        isPassword: element.matches("input[type=password]"),
        looksLikeCode: element.matches("[autocomplete~=one-time-code], input[maxlength='1'], input[maxlength='4'], input[maxlength='5'], input[maxlength='6'], input[maxlength='7'], input[maxlength='8']"),
        looksLikeCard: element.matches("[autocomplete*=cc-]"),
        name: [element.id, element.getAttribute("name")].filter(Boolean).join(" "),
        targets: targets.map((target) => new URL(target, document.baseURI).origin),
        sendsInAddress: buttons.some((button) => button.getAttribute("formmethod")?.toLowerCase() === "get"),
    };
}

/** Codes are never saved, so when in doubt, it is one. */
const CODE_WORDS = /\b(otp|totp|2fa|mfa|pin|tan|sms|one.?time|verification|authenticat\w*|security code|code|kod|cvv|cvc|csc)\b/i;

interface PlannedInput {
    spec: SecretSpec;
    handles: ElementHandle<Element>[];
}

/** Looks up what is about to be filled in. The handles only work for these very elements of this very page. */
async function plan({ fields, submit, purpose }: Input, page: Page, open: Session, isSecure: (url: URL) => boolean): Promise<PlannedInput> {
    const address = new URL(page.url());
    if (!isSecure(address)) {
        throw new BrowserError("This page isn't secure (https), so nothing private can be entered here.");
    }
    if (new Set(fields.map(({ ref }) => ref)).size !== fields.length) {
        throw new BrowserError("Each field can only be filled in once.");
    }

    const handles: ElementHandle<Element>[] = [];
    const described: Array<SecretField & { kindOnPage: string; name: string; isCard: boolean }> = [];
    for (const { ref, isOneTimeCode } of fields) {
        const target = page.locator(`aria-ref=${ref}`);
        const { label, kind } = await inspectElement(target);
        const handle = await target.elementHandle({ timeout: LOOKUP_MS });
        // From the browser itself. A frame from elsewhere would get the values although the owner sees this page's address.
        if (!handle || await handle.ownerFrame() !== page.mainFrame()) {
            throw new BrowserError("This field is in an embedded page, where private input isn't supported. Ask the owner to do this step themselves.");
        }
        const facts = await handle.evaluate(readField);
        if (!facts.isTextField) {
            throw new BrowserError("This isn't a text field.");
        }
        if (facts.targets.some((origin) => origin !== address.origin)) {
            throw new BrowserError("This form sends its fields to another website, so nothing private can be entered here.");
        }
        if (facts.sendsInAddress) {
            throw new BrowserError("This form puts its fields into the address, so nothing private can be entered here.");
        }
        const name = open.secrets.hide(label || "Field without a name").slice(0, 100);
        handles.push(handle);
        described.push({
            label: name,
            kind: isOneTimeCode || facts.looksLikeCode || CODE_WORDS.test(`${label} ${facts.name}`) ? "code" : facts.isPassword ? "password" : "text",
            kindOnPage: kind,
            name: facts.name,
            isCard: facts.looksLikeCard,
        });
    }

    return {
        handles,
        spec: {
            scope: {
                kind: "browser",
                origin: address.origin,
                target: JSON.stringify(described.map(({ kindOnPage, name }) => [kindOnPage, name])),
            },
            action: [
                `Enters it into ${open.secrets.hide(quote(`${address.host}${address.pathname}`))}:`,
                ...described.map(({ label, kindOnPage }) => `${quote(label)} (${quote(kindOnPage, 60)})`),
                submit ? "Then it presses Enter, which usually signs in or sends the form." : "It doesn't send the form yet.",
            ].join("\n"),
            purpose,
            fields: described.map(({ label, kind }) => ({ label, kind })),
            saving: described.some(({ kind, isCard }) => kind === "code" || isCard) ? "never" : "optional",
        },
    };
}

interface PrivateInputOptions {
    sessions: BrowserSessions;
    requests: SecretRequests;
    /** Tells why it isn't available, if it isn't. */
    unavailable?: string;
    /** Only replaced in tests, which have no certificate. */
    isSecure?: (url: URL) => boolean;
}

/** Lets the owner enter passwords and codes into a page without the model seeing them. */
export function createPrivateInput({
    sessions,
    requests,
    unavailable,
    isSecure = ({ protocol }) => protocol === "https:",
}: PrivateInputOptions) {
    const browserFillPrivate = tool({
        description: "Fill in passwords, usernames, one-time codes or other private text on a web page without seeing them: I get a secure form, and what I enter goes straight into the fields. "
            + "Always use this for them and never ask me to send any in the chat. Call it alone, not together with other tools. It only tells you whether it worked; take a new snapshot afterwards.",
        inputSchema: input,
        execute: async (call, { abortSignal, toolCallId }) => {
            try {
                return await sessions.use(call.session, abortSignal, async (open) => {
                    const planned = await plan(call, open.page(), open, isSecure).catch((error: unknown) => {
                        requests.take(toolCallId, undefined);
                        throw error;
                    });
                    const values = requests.take(toolCallId, planned.spec);
                    if (!values) {
                        throw new BrowserError("Nothing was entered. The form expired, or the page changed after I was asked. Take a new snapshot and try again.");
                    }
                    // Before the page has them, so that nothing gets out in between.
                    open.secrets.add(...values);
                    // The main browser may always be signed in, and has rules of its own for that.
                    if (!open.persistent) {
                        open.sensitive = true;
                    }
                    let changed = false;
                    try {
                        for (const [index, handle] of planned.handles.entries()) {
                            // If the page's own script doesn't handle the form, GET would put the values into the address.
                            await handle.evaluate((element) => {
                                if ("form" in element && element.form instanceof HTMLFormElement) {
                                    element.form.setAttribute("method", "post");
                                }
                            });
                            await handle.fill(values[index]!);
                        }
                        // A script that reformats or drops what was entered would make a sign-in fail for no visible reason.
                        for (const [index, handle] of planned.handles.entries()) {
                            changed ||= await handle.inputValue() !== values[index];
                        }
                        if (call.submit && !changed) {
                            await planned.handles.at(-1)!.press("Enter");
                        }
                    } catch {
                        // The original quotes the value.
                        throw new BrowserError("The page didn't take the input. Take a new snapshot to see where it is now.");
                    }
                    if (changed) {
                        return {
                            status: "entered",
                            submitted: false,
                            note: "The page changed what was entered in a field, so it wasn't sent. Take a new snapshot. If the fields look right, send the form with its button; otherwise tell me.",
                        };
                    }
                    return { status: "entered", submitted: call.submit, note: "Take a new snapshot to see what happened. Values are hidden there." };
                });
            } catch (error) {
                return { error: error instanceof BrowserError ? error.message : "The private input failed." };
            }
        },
    });

    /** Always asks, with a form instead of the usual buttons. */
    async function approval(call: InferToolInput<typeof browserFillPrivate>, { toolCallId }: { toolCallId: string }) {
        if (unavailable) {
            return { type: "denied" as const, reason: `Private input isn't available: ${unavailable} Tell the owner. Don't ask for passwords or codes in the chat.` };
        }
        // The SDK asks again when a paused run resumes.
        if (requests.isPrepared(toolCallId)) {
            return "user-approval" as const;
        }
        try {
            const { spec } = await sessions.use(call.session, undefined, (open) => plan(call, open.page(), open, isSecure));
            requests.prepare(toolCallId, spec);
            return "user-approval" as const;
        } catch (error) {
            return { type: "denied" as const, reason: `The owner was not asked. ${error instanceof BrowserError ? error.message : "The page could not be read."}` };
        }
    }

    return { tools: { browserFillPrivate }, approval: { browserFillPrivate: approval } };
}
