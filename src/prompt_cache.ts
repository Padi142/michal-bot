import type { LanguageModelUsage } from "ai";

/** OpenAI caches no prompt shorter than this, so a shorter one can't miss. */
const MIN_CACHED_TOKENS = 1_024;

const formatTokens = (tokens: number) => tokens.toLocaleString("en-US");

function formatDuration(ms: number): string {
    const seconds = Math.round(ms / 1_000);
    if (seconds < 60) {
        return `${seconds} s`;
    }
    const minutes = Math.round(seconds / 60);
    return minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}

/** The parts of a finished step that tell how much of its prompt came from the cache. */
interface ModelCall {
    model: { provider: string; modelId: string };
    usage: LanguageModelUsage;
}

/**
 * Finds model calls that missed the prompt cache. Call it with every finished step.
 * Each step and turn resends the previous prompt of the same model and adds to it, so a call misses
 * when less than half of what it shares with the previous one came from the cache.
 * Only a model that has used its cache before can miss, so one that never caches stays quiet.
 * Returns nothing for providers that don't report usage.
 */
export function createCacheWatch(now = Date.now) {
    const previous = new Map<string, { at: number; inputTokens: number }>();
    const caching = new Set<string>();

    return function check({ model, usage }: ModelCall): { log: string; miss?: string } | undefined {
        const { inputTokens } = usage;
        if (inputTokens === undefined) {
            return;
        }
        // Mistral reports nothing instead of zero.
        const cached = usage.inputTokenDetails.cacheReadTokens ?? 0;
        const key = `${model.provider} ${model.modelId}`;
        const last = previous.get(key);
        previous.set(key, { at: now(), inputTokens });

        const shared = Math.min(inputTokens, last?.inputTokens ?? 0);
        const missed = caching.has(key) && shared >= MIN_CACHED_TOKENS && cached < shared / 2;
        if (cached > 0) {
            caching.add(key);
        }
        const tokens = `${formatTokens(cached)} of ${formatTokens(inputTokens)} input tokens cached`;
        return {
            // The provider's own numbers show whether it reports cached tokens at all. They hold no prompt text.
            log: `Prompt cache ${model.modelId}: ${tokens}${missed ? " (miss)" : ""}${usage.raw ? ` raw=${JSON.stringify(usage.raw)}` : ""}`,
            ...(missed && last && {
                miss: `⚠️ Cache miss on ${model.modelId}: ${tokens}. Previous call ${formatDuration(now() - last.at)} ago.`,
            }),
        };
    };
}
