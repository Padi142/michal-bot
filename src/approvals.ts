import type { ModelMessage } from "ai";
import { and, DrizzleQueryError, eq } from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import type * as schema from "./db/schema";
import { toolApprovals } from "./db/schema";

/** How long the buttons work. */
export const APPROVAL_EXPIRY_MS = 24 * 60 * 60 * 1_000;

/** How often the assistant may ask for private input the wrong way in one run. */
const MAX_ATTEMPTS = 3;

export interface ToolCallRequest {
    approvalId: string;
    toolCallId: string;
    toolName: string;
    input: unknown;
}

export interface AgentTurn {
    text: string;
    responseMessages: ModelMessage[];
    /** Tool calls that must not run until the owner approves them. */
    approvalRequests: ToolCallRequest[];
}

export type RunResult =
    // `messages` is everything the run has seen and said so far.
    | { status: "done"; text: string; messages: ModelMessage[] }
    | { status: "waiting"; text: string; messages: ModelMessage[]; summary: string };

export type DecisionResult =
    // `messages` is the conversation with the decision, for a caller that continues it with a gate of its own.
    | { status: "resumed"; messages: ModelMessage[]; automation: boolean; run: () => Promise<RunResult> }
    | { status: "expired" }
    | { status: "already_decided" };

interface ApprovalGateOptions {
    database: LibSQLDatabase<typeof schema>;
    generate(messages: ModelMessage[]): Promise<AgentTurn>;
    /** Describes a tool call in enough detail for the owner to judge it. */
    describe(request: ToolCallRequest): Promise<string>;
    /** Tells whether a call is approved with a form of its own, which can't approve anything else. */
    needsForm?(request: ToolCallRequest): boolean;
    sendRequest(request: { id: string; summary: string; requests: ToolCallRequest[] }): Promise<unknown>;
    now?: () => Date;
}

const respond = (approvalIds: string[], approved: boolean, reason: string): ModelMessage => ({
    role: "tool",
    content: approvalIds.map((approvalId) => ({
        type: "tool-approval-response",
        approvalId,
        approved,
        ...(approved ? {} : { reason }),
    })),
});

/**
 * Runs the agent and pauses it whenever a tool call needs the owner's approval.
 * Paused runs live in the database, so their buttons keep working after a restart.
 */
export function createApprovalGate({
    database,
    generate,
    describe,
    needsForm = () => false,
    sendRequest,
    now = () => new Date(),
}: ApprovalGateOptions) {
    async function run(messages: ModelMessage[], attempt = 1): Promise<RunResult> {
        const { text, responseMessages, approvalRequests } = await generate(messages);
        const allMessages = [...messages, ...responseMessages];
        if (approvalRequests.length === 0) {
            return { status: "done", text, messages: allMessages };
        }

        const secret = approvalRequests.some(needsForm);
        if (secret && approvalRequests.length > 1) {
            if (attempt >= MAX_ATTEMPTS) {
                throw new Error("The assistant kept asking for private input together with other things.");
            }
            return run([
                ...allMessages,
                respond(approvalRequests.map(({ approvalId }) => approvalId), false,
                    "The owner was not asked. Private input needs a step of its own: call that tool alone, and the others before or after it."),
            ], attempt + 1);
        }

        const id = crypto.randomUUID();
        const summary = (await Promise.all(approvalRequests.map(describe))).join("\n\n");
        try {
            await database.insert(toolApprovals).values({
                id,
                approvalIds: approvalRequests.map(({ approvalId }) => approvalId),
                messages: allMessages,
                secret,
                createdAt: now(),
            });
        } catch (error) {
            // Drizzle's message quotes every parameter, which here can include a whole photo.
            throw new Error("Could not save the approval request.", {
                cause: error instanceof DrizzleQueryError ? error.cause : error,
            });
        }
        await sendRequest({ id, summary, requests: approvalRequests });
        return { status: "waiting", text, messages: allMessages, summary };
    }

    /**
     * Records the decision. Only the first one counts, so a double tap or a crash
     * can never run the approved action twice.
     */
    async function decide(id: string, approved: boolean, reason = "The owner denied this action."): Promise<DecisionResult> {
        const pending = and(eq(toolApprovals.id, id), eq(toolApprovals.state, "pending"));
        const [record] = await database.select().from(toolApprovals).where(pending);
        if (!record) {
            return { status: "already_decided" };
        }

        const expired = now().getTime() - record.createdAt.getTime() > APPROVAL_EXPIRY_MS;
        const [claimed] = await database.update(toolApprovals)
            // The conversation, which can include photos, is no longer needed once it's decided.
            .set({ state: expired ? "expired" : approved ? "approved" : "denied", messages: [] })
            .where(pending)
            .returning({ id: toolApprovals.id });
        if (!claimed) {
            return { status: "already_decided" };
        }
        if (expired) {
            return { status: "expired" };
        }

        const messages: ModelMessage[] = [
            ...record.messages,
            respond(record.approvalIds, approved, reason),
        ];
        return {
            status: "resumed",
            messages,
            automation: record.messages[0]?.providerOptions?.michal?.automation === true,
            run: () => run(messages),
        };
    }

    return { run, decide };
}

const CALLBACK_PREFIX = "apr:";

export const approvalCallbackData = (id: string, approved: boolean) =>
    `${CALLBACK_PREFIX}${id}:${approved ? "y" : "n"}`;

export function parseApprovalCallback(data: string): { id: string; approved: boolean } | null {
    const match = data.match(/^apr:([0-9a-f-]{36}):([yn])$/);
    return match ? { id: match[1]!, approved: match[2] === "y" } : null;
}
