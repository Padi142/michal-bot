import type { ContentPart, FinishReason, ModelMessage, TextStreamPart, ToolSet } from "ai";
import { TelegramError } from "gramio";
import type { AgentTurn } from "./approvals";

/** How long a stopped run waits for tools that are already running. */
const TOOL_GRACE_MS = 10_000;
const DRAFT_CLOSE_MS = 3_000;
const MAX_INPUT_LENGTH = 200;

/** What the owner sees while a reply is being written. */
export interface Draft {
    text: string;
    status?: string;
}

interface LiveReply {
    /** Aborted when the owner stops the reply. */
    signal: AbortSignal;
    update(draft: Draft): void;
    /** Resolves once no draft can arrive after the final message anymore. */
    close(): Promise<void>;
}

export type OpenLiveReply = () => LiveReply;

interface LiveRepliesOptions {
    sendDraft(draftId: number, draft: Draft): Promise<unknown>;
    /** Telegram asks bots to stay at or below one message per second in a chat. */
    intervalMs?: number;
    /** Drafts vanish after 30 seconds and whenever another message is sent, so unchanged ones are resent. */
    refreshMs?: number;
}

/** For a run that nobody watches but that can be stopped. `onStatus` hears what it is doing, without the text. */
export const openSilently = (signal: AbortSignal, onStatus?: (status: string) => void): OpenLiveReply => () => ({
    signal,
    update({ status }) {
        if (status) {
            onStatus?.(status);
        }
    },
    async close() {},
});

/** Shows replies as drafts while they are being written and lets the owner stop them. */
export function createLiveReplies({ sendDraft, intervalMs = 1_000, refreshMs = 5_000 }: LiveRepliesOptions) {
    const running = new Map<number, AbortController>();

    const open: OpenLiveReply = () => {
        // Random, so a stop button from before a restart can't match a new reply.
        const draftId = 1 + Math.floor(Math.random() * (2 ** 31 - 2));
        const controller = new AbortController();
        let draft: Draft = { text: "", status: "Thinking…" };
        let changed = true;
        let refreshAt = 0;
        let pausedUntil = 0;
        let sending: Promise<void> | undefined;

        async function send() {
            changed = false;
            refreshAt = Date.now() + refreshMs;
            try {
                await sendDraft(draftId, draft);
            } catch (error) {
                // Drafts are only a preview, so the run carries on without them for a moment.
                console.error("Could not update the draft:", error instanceof Error ? error.message : error);
                const retryAfter = error instanceof TelegramError ? error.payload?.retry_after : undefined;
                pausedUntil = Date.now() + (retryAfter ? retryAfter * 1_000 : refreshMs);
            }
        }

        function tick() {
            const now = Date.now();
            if (sending || now < pausedUntil || (!changed && now < refreshAt)) {
                return;
            }
            sending = send().finally(() => {
                sending = undefined;
            });
        }

        const timer = setInterval(tick, intervalMs);
        controller.signal.addEventListener("abort", () => clearInterval(timer));
        running.set(draftId, controller);
        tick();

        return {
            signal: controller.signal,
            update(next) {
                draft = next;
                changed = true;
            },
            async close() {
                clearInterval(timer);
                running.delete(draftId);
                if (sending) {
                    await waitAtMost(DRAFT_CLOSE_MS, sending);
                }
            },
        };
    };

    /** Stops one reply, or every running one without an ID. Returns whether there was anything to stop. */
    function stop(draftId?: number): boolean {
        const stopped = [...running].filter(([id]) => draftId === undefined || id === draftId);
        for (const [, controller] of stopped) {
            controller.abort();
        }
        return stopped.length > 0;
    }

    return { open, stop };
}

/** Shown while a tool runs. Never includes the input; tools without a label show their name. */
const toolStatus: Record<string, string> = {
    db_crud: "Using the database…",
    getDbSchema: "Looking at the database…",
    runCode: "Running code…",
    sendMessage: "Sending a message…",
    sendMessageToFriend: "Messaging a friend…",
    manageCronJobs: "Managing the schedule…",
    webSearch: "Searching the web…",
    fetchUrl: "Fetching a web page…",
    browserNavigate: "Opening a web page…",
    browserSnapshot: "Reading a web page…",
    browserClick: "Using a web page…",
    browserFill: "Filling in a web page…",
    browserSelect: "Filling in a web page…",
    browserPressKey: "Using a web page…",
    browserHistory: "Opening a web page…",
    browserScroll: "Reading a web page…",
    browserHover: "Using a web page…",
    browserWait: "Waiting for a web page…",
    browserTabs: "Switching tabs…",
    browserFillPrivate: "Filling in what you entered…",
    callApiWithKey: "Using your key…",
    connectMcpWithKey: "Connecting an MCP server…",
    browserScreenshot: "Taking a screenshot…",
    browserClose: "Closing the browser…",
    searchHistory: "Searching older messages…",
    readHistory: "Reading the earlier exchange…",
    recentHistory: "Reading recent messages…",
    rememberFact: "Updating my memory…",
    updateFact: "Updating my memory…",
    forgetFact: "Updating my memory…",
    listWorkspaces: "Checking workspaces…",
    getWorkspace: "Opening a workspace…",
    searchWorkspaces: "Searching workspaces…",
    manageWorkspace: "Updating a workspace…",
    manageWorkspaceItems: "Updating workspace items…",
    manageMcpServers: "Managing MCP servers…",
    useMcpTool: "Using an MCP server…",
    startBackgroundTask: "Starting a background task…",
    listBackgroundTasks: "Looking at the background tasks…",
    cancelBackgroundTask: "Cancelling a background task…",
    manageWatches: "Managing watches…",
    noteFollowUp: "Noting this for later…",
    manageFollowUps: "Managing follow-ups…",
};

/** Their input can hold a key or password, which must not end up in the history. */
const toolsWithSecrets = ["manageMcpServers", "browserFill"];

/** Waits for a promise, but no longer than the given time. */
async function waitAtMost(ms: number, promise: Promise<unknown>) {
    const { promise: timeout, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, ms);
    await Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

interface ToolRun {
    toolName: string;
    input: unknown;
    outcome: "done" | "failed" | "still running";
    ended: PromiseWithResolvers<void>;
}

/** The parts of a `streamText` result that a turn needs. */
interface ModelRun<TOOLS extends ToolSet> {
    stream: AsyncIterable<TextStreamPart<TOOLS>>;
    content: PromiseLike<ContentPart<TOOLS>[]>;
    finishReason: PromiseLike<FinishReason>;
    responseMessages: PromiseLike<ModelMessage[]>;
}

function createHooks(toolRuns: Map<string, ToolRun>, onToolStart: (status: string) => void, abortSignal?: AbortSignal) {
    return {
        abortSignal,
        // The default logs the error, but `streamTurn` already throws it.
        onError() {},
        onToolExecutionStart({ toolCall: { toolCallId, toolName, input } }: {
            toolCall: { toolCallId: string; toolName: string; input: unknown };
        }) {
            toolRuns.set(toolCallId, { toolName, input, outcome: "still running", ended: Promise.withResolvers() });
            onToolStart(toolStatus[toolName] ?? `Using ${toolName}…`);
        },
        onToolExecutionEnd({ toolCall, toolOutput }: {
            toolCall: { toolCallId: string };
            toolOutput: { type: "tool-result"; output: unknown } | { type: "tool-error" };
        }) {
            const run = toolRuns.get(toolCall.toolCallId);
            if (run) {
                // Our tools report failures to the model as { error }.
                const succeeded = toolOutput.type === "tool-result"
                    && !(toolOutput.output instanceof Object && "error" in toolOutput.output);
                run.outcome = succeeded ? "done" : "failed";
                run.ended.resolve();
            }
        },
    };
}

/**
 * Explains a stopped turn to the owner and, through the history, to the model. Neither has seen a
 * summary of the tools that ran, and the model must not run them again when asked to continue.
 */
function describeStop(text: string, toolRuns: ToolRun[]): string {
    const insideCodeBlock = (text.match(/^\s*```/gm)?.length ?? 0) % 2 === 1;
    const runs = toolRuns.map(({ toolName, input, outcome }) => {
        if (toolsWithSecrets.includes(toolName)) {
            return `- ${toolName} (${outcome})`;
        }
        const details = JSON.stringify(input).replaceAll("`", "'");
        const shortened = details.length > MAX_INPUT_LENGTH ? `${details.slice(0, MAX_INPUT_LENGTH)}…` : details;
        return `- ${toolName} (${outcome}): \`${shortened}\``;
    });
    return [
        insideCodeBlock ? `${text}\n\`\`\`` : text,
        [runs.length > 0 ? "⏹ Stopped. These had already started:" : "⏹ Stopped.", ...runs].join("\n"),
    ].filter(Boolean).join("\n\n");
}

/**
 * Runs `streamText` to the end and returns the complete turn. Without `openLive` nobody is watching,
 * as in a scheduled run, so there are no drafts and nothing to stop. Background tasks use `openSilently`.
 */
export async function streamTurn<TOOLS extends ToolSet>(
    start: (hooks: ReturnType<typeof createHooks>) => ModelRun<TOOLS>,
    openLive?: OpenLiveReply,
    toolGraceMs = TOOL_GRACE_MS,
): Promise<AgentTurn> {
    const live = openLive?.();
    const toolRuns = new Map<string, ToolRun>();
    let text = "";
    let stopped = false;

    try {
        const run = start(createHooks(toolRuns, (status) => live?.update({ text, status }), live?.signal));

        for await (const part of run.stream) {
            switch (part.type) {
                case "start-step":
                    // Keep what earlier steps said, because the owner has already seen it.
                    text = text.trim() && `${text.trim()}\n\n`;
                    live?.update({ text, status: "Thinking…" });
                    break;
                case "text-delta":
                    text += part.text;
                    live?.update({ text });
                    break;
                case "error":
                    // The SDK's promises would still resolve with the steps before the error.
                    throw part.error;
                case "abort":
                    stopped = true;
                    break;
            }
        }
        text = text.trim();

        if (stopped) {
            // A running tool can't be undone, so wait to learn how it ended. The SDK starts no new ones.
            await waitAtMost(toolGraceMs, Promise.all([...toolRuns.values()].map(({ ended }) => ended.promise)));
            return {
                text: describeStop(text, [...toolRuns.values()]),
                // Tells the caller what the run did, since the SDK has no complete messages for it.
                responseMessages: [{
                    role: "assistant",
                    content: [...toolRuns].map(([toolCallId, { toolName, input }]) =>
                        ({ type: "tool-call", toolCallId, toolName, input })),
                }],
                approvalRequests: [],
            };
        }

        // A dropped connection ends the stream without an error.
        const finishReason = await run.finishReason;
        if (finishReason === "interrupted" || finishReason === "error") {
            throw new Error("The model's reply was cut off.");
        }
        if (["length", "content-filter", "other"].includes(finishReason)) {
            text = `${text}\n\n⚠️ This reply may be incomplete, because the model stopped early (${finishReason}).`.trim();
        }

        return {
            text,
            responseMessages: await run.responseMessages,
            approvalRequests: (await run.content).flatMap((part) =>
                part.type === "tool-approval-request" && !part.isAutomatic
                    ? [{
                        approvalId: part.approvalId,
                        toolCallId: part.toolCall.toolCallId,
                        toolName: part.toolCall.toolName,
                        input: part.toolCall.input,
                    }]
                    : []),
        };
    } finally {
        await live?.close();
    }
}
