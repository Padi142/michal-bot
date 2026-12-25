import { describe, expect, test } from "bun:test";
import { runCodeLocal, runCodeWithFallback } from "./code_runner";

describe("code_runner", () => {
    test("runCodeLocal runs bash and typescript with a stripped environment", async () => {
        Bun.env.TEST_SECRET_SHOULD_NOT_LEAK = "super-secret-value";
        try {
            const bashResult = await runCodeLocal({
                language: "bash",
                code: "printf '%s|%s' \"hello\" \"${TEST_SECRET_SHOULD_NOT_LEAK:-missing}\"",
            });
            expect(bashResult).toMatchObject({
                runner: "local",
                exitCode: 0,
                output: "hello|missing",
            });

            const tsResult = await runCodeLocal({
                language: "typescript",
                code: "const n: number = 6 * 7; console.log(n);",
            });
            expect(tsResult).toMatchObject({
                runner: "local",
                exitCode: 0,
                output: "42",
            });
        } finally {
            delete Bun.env.TEST_SECRET_SHOULD_NOT_LEAK;
        }
    });

    test("runCodeLocal enforces timeouts", async () => {
        const result = await runCodeLocal({
            language: "bash",
            code: "sleep 5",
            timeoutMs: 150,
        });
        expect(result.runner).toBe("local");
        expect(result.error).toContain("timed out");
    });

    test("runCodeWithFallback uses E2B when configured and falls back locally on failure or missing key", async () => {
        const localWhenMissing = await runCodeWithFallback(
            { code: "echo hi", language: "bash", internet: false },
            {
                hasE2bKey: () => false,
                runE2b: async () => {
                    throw new Error("should not call E2B");
                },
                runLocal: async () => ({ runner: "local", output: "hi" }),
            },
        );
        expect(localWhenMissing).toEqual({ runner: "local", output: "hi" });

        const fallbackOnQuota = await runCodeWithFallback(
            { code: "echo hi", language: "bash", internet: false },
            {
                hasE2bKey: () => true,
                runE2b: async () => {
                    throw new Error("402 insufficient credits");
                },
                runLocal: async () => ({ runner: "local", output: "hi" }),
            },
        );
        expect(fallbackOnQuota).toEqual({ runner: "local", output: "hi" });

        const e2bPrimary = await runCodeWithFallback(
            { code: "print(1)", language: "python", internet: false },
            {
                hasE2bKey: () => true,
                runE2b: async () => ({ runner: "e2b", output: "1" }),
                runLocal: async () => {
                    throw new Error("should not run local");
                },
            },
        );
        expect(e2bPrimary).toEqual({ runner: "e2b", output: "1" });
    });
});
