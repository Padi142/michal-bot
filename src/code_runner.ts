import { spawn } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_CHARS = 16_000;
/** Unprivileged uid/gid (`nobody:nogroup`) used when the bot runs as root inside Docker. */
const NOBODY_ID = 65_534;

export type CodeLanguage = "python" | "bash" | "typescript" | "javascript";

export interface CodeRunInput {
    code: string;
    language: CodeLanguage;
    internet: boolean;
}

export interface CodeRunResult {
    runner?: "e2b" | "local";
    output?: string;
    results?: unknown[];
    logs?: { stdout: string[]; stderr: string[] };
    exitCode?: number | null;
    error?: string;
}

function truncate(text: string): string {
    return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n…[truncated]` : text;
}

function resolveLocalCommand(language: CodeLanguage, code: string): [string, string[]] | { error: string } {
    if (language === "bash") {
        const shell = Bun.which("bash") ?? Bun.which("sh");
        return shell ? [shell, ["-c", code]] : { error: "No shell (bash/sh) is available in this container." };
    }
    if (language === "javascript" || language === "typescript") {
        return [process.execPath, ["-e", code]];
    }
    const python = Bun.which("python3") ?? Bun.which("python");
    if (python) {
        return [python, ["-c", code]];
    }
    return {
        error: "Python is not installed locally (and E2B is unavailable). Use language 'bash', 'typescript', or 'javascript' instead.",
    };
}

/**
 * Runs a command/script locally inside the container with a stripped environment, timeout,
 * and dropped privileges (`nobody`) when the process runs as root, so container secrets stay unreadable.
 */
export async function runCodeLocal({
    code,
    language,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    abortSignal,
}: {
    code: string;
    language: CodeLanguage;
    timeoutMs?: number;
    abortSignal?: AbortSignal;
}): Promise<CodeRunResult> {
    const resolved = resolveLocalCommand(language, code);
    if ("error" in resolved) {
        return { runner: "local", error: resolved.error };
    }
    const [command, args] = resolved;
    const dropPrivileges = typeof process.getuid === "function" && process.getuid() === 0;

    return new Promise<CodeRunResult>((resolve) => {
        let stdout = "";
        let stderr = "";
        let finished = false;
        let timedOut = false;

        const child = spawn(command, args, {
            cwd: "/tmp",
            env: {
                PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
                HOME: "/tmp",
                TMPDIR: "/tmp",
                TZ: "Europe/Vienna",
            },
            ...(dropPrivileges ? { uid: NOBODY_ID, gid: NOBODY_ID } : {}),
            stdio: ["ignore", "pipe", "pipe"],
        });

        const done = (result: CodeRunResult) => {
            if (finished) {
                return;
            }
            finished = true;
            clearTimeout(timer);
            abortSignal?.removeEventListener("abort", onAbort);
            resolve(result);
        };

        const killChild = () => {
            child.kill("SIGKILL");
        };

        const onAbort = () => {
            killChild();
            done({ runner: "local", error: "Execution aborted." });
        };

        const timer = setTimeout(() => {
            timedOut = true;
            killChild();
        }, timeoutMs);

        if (abortSignal?.aborted) {
            onAbort();
            return;
        }
        abortSignal?.addEventListener("abort", onAbort, { once: true });

        child.stdout.on("data", (chunk: Buffer) => {
            if (stdout.length <= MAX_OUTPUT_CHARS) {
                stdout += chunk.toString("utf8");
            }
        });
        child.stderr.on("data", (chunk: Buffer) => {
            if (stderr.length <= MAX_OUTPUT_CHARS) {
                stderr += chunk.toString("utf8");
            }
        });
        child.on("error", (error) => {
            done({ runner: "local", error: error.message });
        });
        child.on("close", (exitCode) => {
            const cleanStdout = truncate(stdout.trimEnd());
            const cleanStderr = truncate(stderr.trimEnd());
            const logs = {
                stdout: cleanStdout ? [cleanStdout] : [],
                stderr: cleanStderr ? [cleanStderr] : [],
            };
            if (timedOut) {
                done({ runner: "local", error: `Command timed out after ${Math.round(timeoutMs / 1_000)}s.`, logs });
                return;
            }
            if (exitCode !== 0) {
                done({
                    runner: "local",
                    exitCode,
                    error: cleanStderr || `Process exited with code ${exitCode}.`,
                    output: cleanStdout,
                    logs,
                });
                return;
            }
            done({ runner: "local", exitCode, output: cleanStdout, logs });
        });
    });
}

/**
 * Uses E2B when E2B_API_KEY is configured and automatically falls back to local container execution
 * if the key is missing or E2B fails (e.g. out of credits).
 */
export async function runCodeWithFallback(
    input: CodeRunInput,
    {
        abortSignal,
        hasE2bKey = () => Boolean(Bun.env.E2B_API_KEY?.trim()),
        runE2b,
        runLocal = (args) => runCodeLocal({ ...args, abortSignal }),
    }: {
        abortSignal?: AbortSignal;
        hasE2bKey?: () => boolean;
        runE2b: (input: CodeRunInput) => Promise<CodeRunResult>;
        runLocal?: (input: { code: string; language: CodeLanguage }) => Promise<CodeRunResult>;
    },
): Promise<CodeRunResult> {
    if (hasE2bKey()) {
        try {
            return await runE2b(input);
        } catch (error) {
            if (abortSignal?.aborted) {
                throw error;
            }
            console.error("E2B runCode failed, falling back to local execution:", error instanceof Error ? error.message : error);
        }
    }
    return runLocal({ code: input.code, language: input.language });
}

/** What `createReusedSandboxes` needs from a sandbox. */
interface ReusableSandbox {
    readonly sandboxId: string;
    kill(): Promise<unknown>;
}

/**
 * Keeps one runCode sandbox for a while, so that what a run installs or writes is still there for the next one.
 * Runs with and without internet get separate sandboxes, because E2B sets that when it creates one.
 * `create` should make sandboxes that pause when idle, and `connect` resumes one, or returns undefined if it is gone.
 */
export function createReusedSandboxes<S extends ReusableSandbox>({ create, connect }: {
    create: (internet: boolean) => Promise<S>;
    connect: (sandboxId: string) => Promise<S | undefined>;
}) {
    /** Per kind, the sandbox being created or last used. Only in memory: after a restart, the next run starts fresh. */
    const current = new Map<boolean, Promise<string>>();

    return {
        async acquire(internet: boolean): Promise<S> {
            const id = await current.get(internet)?.catch(() => undefined);
            const resumed = id ? await connect(id) : undefined;
            if (resumed) {
                return resumed;
            }
            const created = create(internet);
            current.set(internet, created.then(({ sandboxId }) => sandboxId));
            return created;
        },
        /** For a sandbox that may still be busy with a run that was given up on, so the next run gets a new one. */
        async discard(internet: boolean, sandbox: S) {
            if (await current.get(internet)?.catch(() => undefined) === sandbox.sandboxId) {
                current.delete(internet);
            }
            await sandbox.kill().catch(() => {});
        },
    };
}
