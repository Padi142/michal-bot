import { randomBytes, timingSafeEqual } from "node:crypto";
import { verifyInitData } from "./init_data";
import { MIN_SECRET_LENGTH } from "./redactor";
import type { SavedSecrets, SecretScope } from "./saved";

const MAX_SECRET_LENGTH = 4_096;
/** Shorter than a browser session stays open without use. */
const REQUEST_EXPIRY_MS = 5 * 60_000;
/** From sending the form until the resumed run takes the values. */
const DELIVERY_EXPIRY_MS = 2 * 60_000;

/** What the model is told when nothing was entered. */
export const NOT_ENTERED = "The owner did not enter it in time. Don't ask for it in the chat. Say what is blocked, and ask whether to try again.";

export interface SecretField {
    label: string;
    /** A code only works once, so it is never saved. */
    kind: "password" | "code" | "text" | "key";
}

/** Everything the owner sees and agrees to. The values are only handed over for exactly this. */
export interface SecretSpec {
    scope: SecretScope;
    /** What happens with the values, from real data. */
    action: string;
    /** The model's own words, shown as such. */
    purpose: string;
    fields: SecretField[];
    /** A connection that needs its key again later always saves it, and the form says so. */
    saving: "never" | "optional" | "always";
}

interface SecretRequest {
    approvalId: string;
    toolCallId: string;
    spec: SecretSpec;
    createdAt: Date;
    /** Only the form that was opened last can be sent. */
    form?: { nonce: string; openedBy: string };
    isAnswered: boolean;
    timer: ReturnType<typeof setTimeout>;
}

/** Decides the paused tool call. Resolves to false if it was already decided. */
export type AnswerRequest = (approvalId: string, approved: boolean, reason?: string) => Promise<boolean>;

export type FormReply =
    | { status: "form"; nonce: string; origin: string; action: string; purpose: string; fields: SecretField[]; saving: SecretSpec["saving"]; savedAt?: string }
    | { status: "sent" | "cancelled" | "gone" }
    | { status: "invalid"; message: string };

interface SecretRequestsOptions {
    botToken: string;
    ownerId: string;
    /** Missing without a key to encrypt with. Then nothing can be saved. */
    saved?: SavedSecrets;
    requestExpiryMs?: number;
    deliveryExpiryMs?: number;
    now?: () => Date;
}

const isSame = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function findProblem({ label, kind }: SecretField, value: string | undefined): string | undefined {
    const minimum = kind === "key" ? 8 : MIN_SECRET_LENGTH;
    if (!value || value.length < minimum) {
        return `${label}: at least ${minimum} characters are needed, because anything shorter can't be kept out of what the assistant reads.`;
    }
    // A header or a text field can't hold line breaks and the like.
    if (value.length > MAX_SECRET_LENGTH || /\p{Cc}/u.test(value) || (kind === "key" && !/^[\x21-\x7e]+$/.test(value))) {
        return `${label}: this is too long or contains characters that can't be used.`;
    }
}

/**
 * Gets values from the owner to the code that needs them, past the model.
 *
 * A tool call describes what it needs with `prepare` and pauses for approval. Sending the form is that
 * approval. The values wait in memory until the resumed call takes them with `take`, once and only for what
 * the owner saw. Nothing here is written anywhere, unless the owner chooses to save it.
 */
export function createSecretRequests({
    botToken,
    ownerId,
    saved,
    requestExpiryMs = REQUEST_EXPIRY_MS,
    deliveryExpiryMs = DELIVERY_EXPIRY_MS,
    now = () => new Date(),
}: SecretRequestsOptions) {
    const prepared = new Map<string, { spec: SecretSpec; timer: ReturnType<typeof setTimeout> }>();
    const requests = new Map<string, SecretRequest>();
    const deliveries = new Map<string, { spec: SecretSpec; values: string[]; timer: ReturnType<typeof setTimeout> }>();
    /** Which request each opening of the app belongs to, so that it can't be used for another one. */
    const openings = new Map<string, string>();
    let answer: AnswerRequest | undefined;

    const after = (ms: number, run: () => void) => setTimeout(run, ms).unref();

    function forget(id: string) {
        clearTimeout(requests.get(id)?.timer);
        requests.delete(id);
        openings.forEach((requestId, opening) => requestId === id && openings.delete(opening));
    }

    function dropDelivery(toolCallId: string) {
        clearTimeout(deliveries.get(toolCallId)?.timer);
        deliveries.delete(toolCallId);
    }

    /** Remembers what a tool call needs. What the owner may already have seen doesn't change anymore. */
    function prepare(toolCallId: string, spec: SecretSpec) {
        if (!prepared.has(toolCallId)) {
            prepared.set(toolCallId, { spec, timer: after(requestExpiryMs + deliveryExpiryMs, () => prepared.delete(toolCallId)) });
        }
    }

    const isPrepared = (toolCallId: string) => prepared.has(toolCallId);
    const getSpec = (toolCallId: string) => prepared.get(toolCallId)?.spec;

    /** Starts the time in which the form can be opened, and returns its unguessable ID. */
    function start(approvalId: string, toolCallId: string): string {
        const spec = getSpec(toolCallId);
        if (!spec) {
            throw new Error("There is nothing to enter for this tool call.");
        }
        const id = randomBytes(32).toString("base64url");
        requests.set(id, {
            approvalId,
            toolCallId,
            spec,
            createdAt: now(),
            isAnswered: false,
            timer: after(requestExpiryMs, () => {
                forget(id);
                void answer?.(approvalId, false, NOT_ENTERED).catch(() => console.error("Could not end an expired secret request."));
            }),
        });
        return id;
    }

    /** Finds an open request, if the owner opened the app for it. */
    function check(id: string, initData: string): { request: SecretRequest; opening: string } | undefined {
        const request = requests.get(id);
        const isOpen = request && !request.isAnswered && now().getTime() - request.createdAt.getTime() < requestExpiryMs;
        const opening = isOpen && verifyInitData(initData, { botToken, ownerId, notBefore: request.createdAt, now: now() });
        return opening && (openings.get(opening) ?? id) === id ? { request, opening } : undefined;
    }

    async function open(id: string, initData: string): Promise<FormReply> {
        const found = check(id, initData);
        if (!found) {
            return { status: "gone" };
        }
        const { request, opening } = found;
        const { scope, action, purpose, fields, saving } = request.spec;
        const nonce = randomBytes(32).toString("base64url");
        openings.set(opening, id);
        request.form = { nonce, openedBy: opening };
        const existing = saving === "optional" ? await saved?.find(scope) : undefined;
        return {
            status: "form", nonce, origin: scope.origin, action, purpose, fields,
            saving: saved ? saving : "never",
            ...(existing ? { savedAt: existing.createdAt.toISOString().slice(0, 10) } : {}),
        };
    }

    /** Takes the request if this is its latest form. From then on, no other form can. */
    function claim(id: string, initData: string, nonce: string): SecretRequest | undefined {
        const found = check(id, initData);
        const form = found?.request.form;
        if (!found || !form || form.openedBy !== found.opening || !isSame(form.nonce, nonce)) {
            return undefined;
        }
        found.request.isAnswered = true;
        return found.request;
    }

    async function submit(
        id: string,
        initData: string,
        { nonce, values, useSaved = false, save = false }: { nonce: string; values?: string[]; useSaved?: boolean; save?: boolean },
    ): Promise<FormReply> {
        const request = claim(id, initData, nonce);
        if (!request) {
            return { status: "gone" };
        }
        const { spec, toolCallId, approvalId } = request;
        const tryAgain = (message: string): FormReply => {
            request.isAnswered = false;
            return { status: "invalid", message };
        };

        const given = useSaved && spec.saving === "optional" ? await saved?.open(spec.scope).catch(() => undefined) : values;
        if (!given || given.length !== spec.fields.length) {
            return tryAgain(useSaved ? "The saved one can't be used anymore. Enter it again." : "Fill in every field.");
        }
        // Phone keyboards add a space after a suggested word, which no username has. Passwords stay exactly as typed.
        const entered = given.map((value, index) => spec.fields[index]?.kind === "text" ? value.trim() : value);
        const problem = spec.fields.map((field, index) => findProblem(field, entered[index])).find(Boolean);
        if (problem) {
            return tryAgain(problem);
        }

        deliveries.set(toolCallId, { spec, values: entered, timer: after(deliveryExpiryMs, () => dropDelivery(toolCallId)) });
        const isResumed = await answer?.(approvalId, true).catch(() => false);
        forget(id);
        if (!isResumed) {
            dropDelivery(toolCallId);
            return { status: "gone" };
        }
        if (save && !useSaved && spec.saving === "optional") {
            // The error could quote the row.
            await saved?.save(spec.scope, describeFields(spec), entered).catch(() => console.error("Could not save a secret."));
        }
        return { status: "sent" };
    }

    async function cancel(id: string, initData: string, nonce: string): Promise<FormReply> {
        const request = claim(id, initData, nonce);
        if (!request) {
            return { status: "gone" };
        }
        forget(id);
        await answer?.(request.approvalId, false).catch(() => console.error("Could not cancel a secret request."));
        return { status: "cancelled" };
    }

    /** Hands the values over once, and only if they are for exactly this. */
    function take(toolCallId: string, spec: SecretSpec | undefined): string[] | undefined {
        const delivery = deliveries.get(toolCallId);
        dropDelivery(toolCallId);
        clearTimeout(prepared.get(toolCallId)?.timer);
        prepared.delete(toolCallId);
        return delivery && spec && Bun.deepEquals(delivery.spec, spec, true) ? delivery.values : undefined;
    }

    /** Closes the form of a call that was decided another way, such as with the button in the chat. */
    function close(approvalId: string) {
        for (const [id, request] of requests) {
            if (request.approvalId === approvalId && !request.isAnswered) {
                forget(id);
                dropDelivery(request.toolCallId);
            }
        }
    }

    /** Without this, nothing that is entered gets anywhere. */
    function begin(handler: AnswerRequest) {
        answer = handler;
    }

    /** Forgets everything, for shutdown. */
    function stop() {
        answer = undefined;
        [...requests.keys()].forEach(forget);
        [...deliveries.keys()].forEach(dropDelivery);
        prepared.forEach(({ timer }) => clearTimeout(timer));
        prepared.clear();
    }

    return { prepare, isPrepared, getSpec, start, open, submit, cancel, take, close, begin, stop };
}

export const describeFields = ({ fields }: Pick<SecretSpec, "fields">) => fields.map(({ label }) => label).join(", ");

export type SecretRequests = ReturnType<typeof createSecretRequests>;
