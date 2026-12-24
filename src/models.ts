import { mistral } from "@ai-sdk/mistral";
import { openrouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";

const DEFAULT_MODEL = "mistral-large-latest";

/** OpenRouter IDs are always `provider/model`; Mistral's own IDs never contain a slash. */
export function getLanguageModel(modelName = Bun.env.DEFAULT_MODEL || DEFAULT_MODEL): LanguageModel {
    return modelName.includes("/") ? openrouter(modelName) : mistral(modelName);
}

export const guestModel = mistral(DEFAULT_MODEL);
export const visionModel = mistral(DEFAULT_MODEL);
