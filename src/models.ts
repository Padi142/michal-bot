import { mistral } from "@ai-sdk/mistral";
import { openrouter } from "@openrouter/ai-sdk-provider";
import { wrapLanguageModel } from "ai";
import { z } from "zod";
import { createChatGpt, USAGE_URL, withoutChatGptParts } from "./chatgpt/model";
import { chatGptSession } from "./chatgpt/session";

const DEFAULT_MODEL = "mistral-large-latest";

/** The owner can change this at runtime with /model. */
const getModelName = () => Bun.env.DEFAULT_MODEL || DEFAULT_MODEL;

const chatGpt = createChatGpt(chatGptSession);
const CHATGPT_PREFIX = "chatgpt:";

/** The model ID within the owner's ChatGPT plan, for names like `chatgpt:<model>`. */
const getChatGptModelId = (modelName: string) =>
    modelName.startsWith(CHATGPT_PREFIX) ? modelName.slice(CHATGPT_PREFIX.length) : undefined;

/** OpenRouter IDs are always `provider/model`; Mistral's own IDs never contain a slash. */
const isOpenRouterModel = (modelName: string) => modelName.includes("/") && !modelName.startsWith(CHATGPT_PREFIX);

/**
 * The model for the owner's own runs. Never use it for a guest: OpenAI's terms forbid that anyone
 * else's activity causes requests to the owner's ChatGPT account. They also require consent for runs
 * in the background, that is while the owner isn't in the chat. Without it, those use Mistral.
 */
export async function getOwnerModel({ background }: { background: boolean }) {
    const modelName = getModelName();
    const chatGptModelId = getChatGptModelId(modelName);
    if (chatGptModelId !== undefined && (!background || await chatGptSession.allowsBackground())) {
        return chatGpt.model(chatGptModelId);
    }
    const mistralModelId = chatGptModelId === undefined ? modelName : DEFAULT_MODEL;
    return wrapLanguageModel({
        model: isOpenRouterModel(modelName) ? openrouter(modelName) : mistral(mistralModelId),
        middleware: withoutChatGptParts,
    });
}

/** Handles `/model <name>` and returns the reply. Throws if a ChatGPT model is chosen without being signed in. */
export async function selectModel(modelName: string): Promise<string> {
    const chatGptModelId = getChatGptModelId(modelName);
    if (chatGptModelId === undefined) {
        Bun.env.DEFAULT_MODEL = modelName;
        return `Default model set to ${modelName}`;
    }

    await chatGptSession.getAccessToken();
    // Only a convenience, so the choice still counts if the list can't be read.
    const available = await chatGpt.listModels().catch((error): string[] => {
        console.error("Could not check the ChatGPT model:", error);
        return [];
    });
    if (!chatGptModelId && available.length === 0) {
        return `Add the name of a model, as in /model ${CHATGPT_PREFIX}<model>. I could not read the list of your plan's models.`;
    }
    if (!available.includes(chatGptModelId) && available.length > 0) {
        return `Your ChatGPT plan offers these models:\n${available.map((id) => CHATGPT_PREFIX + id).join("\n")}`;
    }

    Bun.env.DEFAULT_MODEL = modelName;
    return [
        `Default model set to ${modelName}. It uses your ChatGPT plan: ${USAGE_URL}`,
        await chatGptSession.allowsBackground()
            ? "Automations and the morning brief use it too."
            : `Automations and the morning brief use ${DEFAULT_MODEL}, because you did not allow them to use your plan.`,
    ].join("\n");
}

const mistralModelList = z.object({
    data: z.array(z.object({
        id: z.string(),
        aliases: z.array(z.string()).optional(),
        deprecation: z.string().nullish(),
        capabilities: z.object({ completion_chat: z.boolean(), function_calling: z.boolean() }),
    })),
});

/**
 * The Mistral models the owner's runs can use, since they need tools. Mistral lists a model under its
 * dated ID and under each alias, so this keeps one name per model and prefers the `-latest` one.
 */
export function mistralChatModels({ data }: z.infer<typeof mistralModelList>): string[] {
    const seen = new Set<string>();
    return data.flatMap(({ id, aliases = [], deprecation, capabilities }) => {
        const names = [id, ...aliases];
        if (deprecation || !capabilities.completion_chat || !capabilities.function_calling || names.some((name) => seen.has(name))) {
            return [];
        }
        names.forEach((name) => seen.add(name));
        return [names.find((name) => name.endsWith("-latest")) ?? id];
    });
}

async function listMistralModels(): Promise<string[]> {
    if (!Bun.env.MISTRAL_API_KEY) {
        return [];
    }
    try {
        const response = await fetch("https://api.mistral.ai/v1/models", {
            headers: { Authorization: `Bearer ${Bun.env.MISTRAL_API_KEY}` },
            signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) {
            throw new Error(`status ${response.status}`);
        }
        return mistralChatModels(mistralModelList.parse(await response.json()));
    } catch (error) {
        console.error("Could not list the Mistral models:", error instanceof Error ? error.message : error);
        return [];
    }
}

/**
 * What `/model` offers: the ChatGPT plan's models if the owner is signed in, then Mistral's.
 * OpenRouter has too many to list. The current model is always included, so the owner sees it.
 */
export async function listModelChoices(): Promise<{ current: string; models: string[] }> {
    const [plan, mistralModels] = await Promise.all([
        chatGpt.listModels().catch((error): string[] => {
            console.error("Could not list the ChatGPT models:", error instanceof Error ? error.message : error);
            return [];
        }),
        listMistralModels(),
    ]);
    const current = getModelName();
    const models = [...plan.map((id) => CHATGPT_PREFIX + id), ...mistralModels];
    return { current, models: models.includes(current) ? models : [current, ...models] };
}

const openRouterModelInfo = z.object({
    data: z.object({
        architecture: z.object({ input_modalities: z.array(z.string()) }),
        context_length: z.number().positive().optional(),
    }),
});

const modelInfo = new Map<string, z.infer<typeof openRouterModelInfo>["data"]>();

async function getRouterInfo(modelName: string) {
    const cached = modelInfo.get(modelName);
    if (cached) {
        return cached;
    }
    try {
        const response = await fetch(`https://openrouter.ai/api/v1/models/${modelName}/endpoints`, {
            signal: AbortSignal.timeout(5_000),
        });
        const { data } = openRouterModelInfo.parse(await response.json());
        modelInfo.set(modelName, data);
        return data;
    } catch {
        console.error("Could not check the OpenRouter model's capabilities.");
    }
}

export async function supportsImages(modelName = getModelName()): Promise<boolean> {
    return !isOpenRouterModel(modelName)
        || Boolean((await getRouterInfo(modelName))?.architecture.input_modalities.includes("image"));
}

const mistralWindows = new Map<string, number>();
const mistralInfo = z.object({ max_context_length: z.number().int().positive() });

/** Large windows are model-specific. Keep conservative limits if metadata is unavailable. */
export async function contextWindow({ provider, modelId }: Awaited<ReturnType<typeof getOwnerModel>>) {
    if (provider === "openrouter") {
        return (await getRouterInfo(modelId))?.context_length ?? 16_384;
    }
    if (provider === "openai.responses") {
        return await chatGpt.contextWindow(modelId).catch(() => undefined) ?? 128_000;
    }
    const cached = mistralWindows.get(modelId);
    if (cached) {
        return cached;
    }
    let window = modelId === DEFAULT_MODEL ? 128_000 : 32_768;
    if (Bun.env.MISTRAL_API_KEY) {
        try {
            const response = await fetch(`https://api.mistral.ai/v1/models/${encodeURIComponent(modelId)}`, {
                headers: { Authorization: `Bearer ${Bun.env.MISTRAL_API_KEY}` },
                signal: AbortSignal.timeout(5_000),
            });
            if (response.ok) {
                window = mistralInfo.parse(await response.json()).max_context_length;
            }
        } catch {
            console.error("Could not check the model context window. Using the fallback limit.");
        }
    }
    mistralWindows.set(modelId, window);
    return window;
}

// Fixed, so that nothing a guest does can reach the model the owner chose.
/**
 * Friends' chats stay on Mistral, off the owner's ChatGPT plan. Without a Mistral key they would all fail, so then
 * they get what automations get: the owner's plan if the owner allowed runs they didn't start, the owner's model otherwise.
 */
export async function getGuestModel() {
    return Bun.env.MISTRAL_API_KEY?.trim() ? mistral(DEFAULT_MODEL) : getOwnerModel({ background: true });
}
/** Describes photos and screenshots for a model that can't see. Mistral with a key, otherwise the owner's model, which can. */
export async function getVisionModel() {
    return Bun.env.MISTRAL_API_KEY?.trim() ? mistral(DEFAULT_MODEL) : getOwnerModel({ background: true });
}
// Pinned, because `voxtral-mini-latest` still points to a deprecated model.
export const voiceModel = mistral.transcription("voxtral-mini-transcribe-3-0");
