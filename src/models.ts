import { mistral } from "@ai-sdk/mistral";
import { openrouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import { z } from "zod";

const DEFAULT_MODEL = "mistral-large-latest";

/** The owner can change this at runtime with /model. */
const getModelName = () => Bun.env.DEFAULT_MODEL || DEFAULT_MODEL;

/** OpenRouter IDs are always `provider/model`; Mistral's own IDs never contain a slash. */
const isOpenRouterModel = (modelName: string) => modelName.includes("/");

export function getLanguageModel(modelName = getModelName()): LanguageModel {
    return isOpenRouterModel(modelName) ? openrouter(modelName) : mistral(modelName);
}

const openRouterModelInfo = z.object({
    data: z.object({ architecture: z.object({ input_modalities: z.array(z.string()) }) }),
});

/**
 * Whether a model can look at photos. Mistral's general models all can. OpenRouter has both kinds,
 * so its public model list decides; without an answer, assume no, since a description always works.
 */
export async function supportsImages(modelName = getModelName()): Promise<boolean> {
    if (!isOpenRouterModel(modelName)) {
        return true;
    }
    try {
        const response = await fetch(`https://openrouter.ai/api/v1/models/${modelName}/endpoints`, {
            signal: AbortSignal.timeout(5_000),
        });
        const { data } = openRouterModelInfo.parse(await response.json());
        return data.architecture.input_modalities.includes("image");
    } catch (error) {
        console.error(`Could not check whether ${modelName} accepts images:`, error);
        return false;
    }
}

export const guestModel = mistral(DEFAULT_MODEL);
export const visionModel = mistral(DEFAULT_MODEL);
// Pinned, because `voxtral-mini-latest` still points to a deprecated model.
export const voiceModel = mistral.transcription("voxtral-mini-transcribe-3-0");
