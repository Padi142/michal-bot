import { z } from "zod";

/** Keeps the listed names of checks and threads from filling the context. */
const MAX_NAME_LENGTH = 100;
const MAX_VALUE_LENGTH = 500;
const MAX_NAMES = 20;

const server = z.string().trim().min(1).max(100).describe("The name of the connected MCP server.");
const values = (meaning: string) => z.array(z.string().min(1).max(200)).max(20).describe(meaning);

const t3Threads = z.object({
    type: z.literal("t3_threads"),
    server,
    threads: z.array(z.object({
        threadId: z.string().min(1).max(300),
        runId: z.string().min(1).max(300).optional().describe("The run that must end, as returned when it was started. Without it, the latest run counts, which can be an older one if you have just sent a message."),
        environmentId: z.string().min(1).max(300).optional().describe("Only for a thread on a linked machine."),
    })).min(1).max(10),
}).describe("T3 Code agents. Ends once all of them are finished, or as soon as one needs an answer or approval.");

const pullRequestChecks = z.object({
    type: z.literal("pull_request_checks"),
    server,
    via: z.enum(["t3", "github"]).describe("Whose pull_request_read tool the server has: T3 Code's or GitHub's own."),
    repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/).describe("owner/name"),
    number: z.number().int().positive(),
}).describe("The CI checks of a pull request. Ends once all have passed, or as soon as one fails.");

const mcpTool = z.object({
    type: z.literal("mcp_tool"),
    server,
    tool: z.string().min(1).max(200).describe("A tool that its server marks as read-only."),
    arguments: z.record(z.string(), z.unknown()).default({}),
    path: z.string().max(200).default("").describe("Where the value is in the tool's JSON result, such as 'run.status' or 'jobs.0.state'. Leave it empty to compare the whole text."),
    succeeded: values("Values that mean success. They must match exactly.").min(1),
    failed: values("Values that mean failure.").default([]),
    blocked: values("Values that mean someone has to do something first.").default([]),
}).describe("Anything else that a read-only MCP tool can tell, such as a deployment. Ends once the value is one of those listed.");

/** What can be watched. To add a kind, add its schema here and its check to `createProbe`. */
export const watchTarget = z.union([t3Threads, pullRequestChecks, mcpTool]);

export type WatchTarget = z.infer<typeof watchTarget>;

export interface ProbeResult {
    status: "pending" | "succeeded" | "failed" | "blocked";
    /** The facts behind the status. Services choose parts of it, so it counts as outside content. */
    detail: unknown;
}

/** Calls an MCP tool and returns its text. Throws errors that are safe to show, also if the tool itself failed. */
export type ReadMcpTool = (
    call: { server: string; tool: string; arguments: Record<string, unknown> },
    options: {
        abortSignal: AbortSignal;
        /** Refuses a tool that its server doesn't mark as read-only. */
        requireReadOnly: boolean;
    },
) => Promise<string>;

const shorten = (name: string, length = MAX_NAME_LENGTH) => name.length > length ? `${name.slice(0, length)}…` : name;

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        throw new Error("The tool's result is not JSON.");
    }
}

/** Reads a result whose shape is known. The error doesn't quote the result, which anyone may have written. */
function parseResult<T extends z.ZodType>(schema: T, text: string): z.infer<T> {
    const parsed = schema.safeParse(parseJson(text));
    if (!parsed.success) {
        throw new Error("The tool's result doesn't look as expected.");
    }
    return parsed.data;
}

const t3WaitResult = z.object({ runId: z.string().nullable(), status: z.string(), timedOut: z.boolean() });
const t3ReadResult = z.object({ thread: z.object({ pendingRequestCount: z.number() }) });
const t3PullRequest = z.object({
    checks: z.object({ passed: z.number(), pending: z.number(), failed: z.array(z.unknown()) }),
});
const githubCheckRuns = z.object({
    total_count: z.number(),
    check_runs: z.array(z.object({ name: z.string(), status: z.string(), conclusion: z.string().nullish() })),
});

const GITHUB_PASSED = ["success", "neutral", "skipped"];

function judgeChecks({ passed, pending, failed }: { passed: number; pending: number; failed: string[] }): ProbeResult {
    return {
        // A new pull request has no checks yet, which must not look like success.
        status: failed.length > 0 ? "failed" : pending > 0 || passed === 0 ? "pending" : "succeeded",
        detail: { passed, pending, failed: failed.slice(0, MAX_NAMES).map((name) => shorten(name)) },
    };
}

/** Follows a path such as "jobs.0.state". */
function readPath(value: unknown, path: string): unknown {
    return path.split(".").reduce<unknown>((current, key) =>
        current instanceof Object && Object.hasOwn(current, key) ? Reflect.get(current, key) : undefined, value);
}

/** Checks targets with plain tool calls. No model is involved, so a pending watch costs next to nothing. */
export function createProbe(readTool: ReadMcpTool) {
    async function checkThread(
        name: string,
        { threadId, runId, environmentId }: z.infer<typeof t3Threads>["threads"][number],
        abortSignal: AbortSignal,
    ) {
        const read = (tool: string, input: Record<string, unknown>) => readTool(
            { server: name, tool, arguments: { threadId, ...(environmentId ? { environmentId } : {}), ...input } },
            { abortSignal, requireReadOnly: false },
        );
        const run = parseResult(t3WaitResult, await read("t3_thread_wait", {
            timeoutMs: 1,
            untilDelegatedWorkSettled: true,
            ...(runId ? { runId } : {}),
        }));
        // No run at all means that it hasn't started yet.
        if (!run.timedOut && run.runId !== null) {
            return { threadId, status: shorten(run.status), state: run.status === "completed" ? "succeeded" as const : "failed" as const };
        }
        // Its status doesn't tell whether it needs someone: "waiting" only means that a run is wrapping up.
        const { thread } = parseResult(t3ReadResult, await read("t3_thread_read", { limit: 1, runLimit: 1, maxCharsPerItem: 1 }));
        return thread.pendingRequestCount > 0
            ? { threadId, status: "needs an answer or approval", state: "blocked" as const }
            : { threadId, status: shorten(run.status), state: "pending" as const };
    }

    return async function probe(target: WatchTarget, abortSignal: AbortSignal): Promise<ProbeResult> {
        switch (target.type) {
            case "t3_threads": {
                const threads = await Promise.all(target.threads.map((thread) => checkThread(target.server, thread, abortSignal)));
                const has = (state: ProbeResult["status"]) => threads.some((thread) => thread.state === state);
                return {
                    status: has("blocked") ? "blocked" : has("pending") ? "pending" : has("failed") ? "failed" : "succeeded",
                    detail: threads.map(({ threadId, status }) => ({ threadId, status })),
                };
            }
            case "pull_request_checks": {
                const [owner, repo] = target.repository.split("/");
                const text = await readTool({
                    server: target.server,
                    tool: "pull_request_read",
                    arguments: target.via === "t3"
                        ? { repository: target.repository, number: target.number }
                        : { method: "get_check_runs", owner, repo, pullNumber: target.number, perPage: 100 },
                }, { abortSignal, requireReadOnly: false });
                if (target.via === "t3") {
                    const { checks } = parseResult(t3PullRequest, text);
                    return judgeChecks({
                        ...checks,
                        failed: checks.failed.map((check) => typeof check === "string" ? check : JSON.stringify(check)),
                    });
                }
                const { total_count, check_runs } = parseResult(githubCheckRuns, text);
                const completed = check_runs.filter(({ status }) => status === "completed");
                const passed = completed.filter(({ conclusion }) => GITHUB_PASSED.includes(conclusion ?? ""));
                return judgeChecks({
                    passed: passed.length,
                    // Counts the ones beyond the first page too, so that they can't be mistaken for passed.
                    pending: Math.max(total_count, check_runs.length) - completed.length,
                    failed: completed.filter((run) => !passed.includes(run)).map(({ name }) => name),
                });
            }
            case "mcp_tool": {
                const text = await readTool(target, { abortSignal, requireReadOnly: true });
                const found = target.path ? readPath(parseJson(text), target.path) : text.trim();
                if (found === undefined) {
                    throw new Error(`The tool's result has nothing at "${target.path}".`);
                }
                const value = typeof found === "string" ? found : JSON.stringify(found);
                const status = (["failed", "blocked", "succeeded"] as const).find((name) => target[name].includes(value));
                return { status: status ?? "pending", detail: { value: shorten(value, MAX_VALUE_LENGTH) } };
            }
        }
    };
}
