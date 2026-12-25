import { describe, expect, test } from "bun:test";
import { createProbe, watchTarget, type ReadMcpTool } from "./watch_probes";

const signal = new AbortController().signal;

/** Answers tool calls with the given results and checks one target. */
function check(target: unknown, answer: (call: Parameters<ReadMcpTool>[0]) => unknown) {
    const calls: Array<Parameters<ReadMcpTool>[0] & { requireReadOnly: boolean }> = [];
    const probe = createProbe(async (call, { requireReadOnly }) => {
        calls.push({ ...call, requireReadOnly });
        const result = answer(call);
        return typeof result === "string" ? result : JSON.stringify(result);
    });
    return { calls, result: probe(watchTarget.parse(target), signal) };
}

describe("T3 Code agents", () => {
    /** Each thread's run status, and whether it has ended or has open questions. */
    const agents = (states: Record<string, { status: string; ended?: boolean; questions?: number }>) => check(
        { type: "t3_threads", server: "t3", threads: Object.keys(states).map((threadId) => ({ threadId })) },
        ({ tool, arguments: { threadId } }) => {
            const { status, ended = false, questions = 0 } = states[String(threadId)]!;
            return tool === "t3_thread_wait"
                ? { threadId, runId: status === "idle" ? null : "run", status, timedOut: !ended }
                : { thread: { pendingRequestCount: questions }, items: [] };
        },
    );
    const done = { status: "completed", ended: true };

    test("waits for all of them", async () => {
        expect((await agents({ a: done, b: { status: "running" } }).result).status).toBe("pending");
        expect((await agents({ a: done, b: done }).result).status).toBe("succeeded");
        expect((await agents({ a: done, b: { status: "failed", ended: true } }).result).status).toBe("failed");
    });

    test("a run that wraps up, has delegated work or hasn't started is not finished", async () => {
        for (const state of [{ status: "waiting" }, { status: "completed" }, { status: "idle", ended: true }]) {
            expect((await agents({ a: state }).result).status).toBe("pending");
        }
    });

    test("an open question counts at once, even while others work", async () => {
        const { status, detail } = await agents({ a: { status: "running", questions: 1 }, b: { status: "running" } }).result;
        expect(status).toBe("blocked");
        expect(detail).toEqual([{ threadId: "a", status: "needs an answer or approval" }, { threadId: "b", status: "running" }]);
    });
});

describe("CI checks", () => {
    const pullRequest = { type: "pull_request_checks", server: "x", repository: "o/r", number: 7 };
    const t3 = (checks: unknown) => check({ ...pullRequest, via: "t3" }, () => ({ state: "open", checks })).result;
    const github = (check_runs: Array<{ name: string; status: string; conclusion: string | null }>, total_count = check_runs.length) =>
        check({ ...pullRequest, via: "github" }, () => ({ total_count, check_runs }));
    const run = (conclusion: string | null) => ({ name: `ci ${conclusion}`, status: conclusion ? "completed" : "in_progress", conclusion });

    test("reads T3 Code's counts", async () => {
        expect((await t3({ passed: 0, pending: 0, failed: [] })).status).toBe("pending");
        expect((await t3({ passed: 1, pending: 1, failed: [] })).status).toBe("pending");
        expect((await t3({ passed: 2, pending: 0, failed: [] })).status).toBe("succeeded");
        expect(await t3({ passed: 1, pending: 1, failed: ["test"] }))
            .toEqual({ status: "failed", detail: { passed: 1, pending: 1, failed: ["test"] } });
    });

    test("reads GitHub's check runs", async () => {
        const { calls, result } = github([run("success"), run("skipped")]);
        expect((await result).status).toBe("succeeded");
        expect(calls[0]).toMatchObject({ tool: "pull_request_read", arguments: { method: "get_check_runs", owner: "o", repo: "r", pullNumber: 7 } });
        expect((await github([run("success"), run(null)]).result).status).toBe("pending");
        expect((await github([run("success")], 2).result).status).toBe("pending");
        expect(await github([run("cancelled"), run(null)]).result).toMatchObject({ status: "failed", detail: { failed: ["ci cancelled"] } });
    });

    test("never takes an unexpected answer for a result", async () => {
        await expect(t3(undefined)).rejects.toThrow("doesn't look as expected");
        await expect(check({ ...pullRequest, via: "t3" }, () => "<html>").result).rejects.toThrow("not JSON");
    });
});

describe("other tools", () => {
    const target = { type: "mcp_tool", server: "x", tool: "get", path: "jobs.0.state", succeeded: ["READY"], failed: ["ERROR"], blocked: ["HOLD"] };

    test.each([["READY", "succeeded"], ["ERROR", "failed"], ["HOLD", "blocked"], ["BUILDING", "pending"]] as const)(
        "%s means %s", async (state, status) => {
            const { calls, result } = check(target, () => ({ jobs: [{ state }] }));
            expect(await result).toEqual({ status, detail: { value: state } });
            expect(calls[0]!.requireReadOnly).toBe(true);
        });

    test("compares plain text without a path, and reports a missing value", async () => {
        expect((await check({ ...target, path: "" }, () => "READY\n").result).status).toBe("succeeded");
        await expect(check(target, () => ({ jobs: [] })).result).rejects.toThrow('nothing at "jobs.0.state"');
    });
});
