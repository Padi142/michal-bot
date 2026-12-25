import type { LanguageModelUsage } from "ai";
import { describe, expect, test } from "bun:test";
import { createCacheWatch } from "./prompt_cache";

const model = { provider: "openai.responses", modelId: "gpt-x" };

const usage = (inputTokens: number | undefined, cacheReadTokens?: number): LanguageModelUsage => ({
    inputTokens,
    inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens, cacheWriteTokens: undefined },
    outputTokens: 10,
    outputTokenDetails: { textTokens: 10, reasoningTokens: undefined },
    totalTokens: undefined,
});

function setup() {
    let time = 0;
    const check = createCacheWatch(() => time);
    return (inputTokens: number | undefined, cached?: number, after = 1_000) => {
        time += after;
        return check({ model, usage: usage(inputTokens, cached) });
    };
}

describe("prompt cache watch", () => {
    test("accepts a step that reused the previous prompt, even below a large tool result", () => {
        const call = setup();
        call(10_000, 9_984);
        const step = call(40_000, 9_984);
        expect(step?.miss).toBeUndefined();
        expect(step?.log).toBe("Prompt cache gpt-x: 9,984 of 40,000 input tokens cached");
        const raw = createCacheWatch()({ model, usage: { ...usage(2_000, 0), raw: { input_tokens: 2_000 } } });
        expect(raw?.log).toBe('Prompt cache gpt-x: 0 of 2,000 input tokens cached raw={"input_tokens":2000}');
    });

    test("reports a call that reused less than half of the shared prompt", () => {
        const call = setup();
        call(20_000, 19_000);
        expect(call(21_000, 2_048, 23 * 60_000)?.miss)
            .toBe("⚠️ Cache miss on gpt-x: 2,048 of 21,000 input tokens cached. Previous call 23 min ago.");
        // Mistral leaves the cached tokens out when there are none.
        expect(call(22_000)?.miss).toContain("0 of 22,000");
    });

    test("stays quiet for a model that never cached, short prompts and missing usage", () => {
        const call = setup();
        call(5_000);
        expect(call(6_000)?.miss).toBeUndefined();
        call(5_000, 4_000);
        expect(call(900)?.miss).toBeUndefined();
        expect(call(undefined)).toBeUndefined();
    });
});
