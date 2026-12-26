import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { chatGptSession } from "./chatgpt/session";
import { getGuestModel, getOwnerModel, mistralChatModels, selectModel, supportsImages, visionModel, voiceModel } from "./models";

const before = Bun.env.DEFAULT_MODEL;
const getAccessToken = spyOn(chatGptSession, "getAccessToken");
const allowsBackground = spyOn(chatGptSession, "allowsBackground");

afterEach(() => {
    Bun.env.DEFAULT_MODEL = before ?? "";
});

// Other test files share this process.
afterAll(() => {
    getAccessToken.mockRestore();
    allowsBackground.mockRestore();
});

const describeOwnerModel = async (modelName: string, background: boolean) => {
    Bun.env.DEFAULT_MODEL = modelName;
    const { provider, modelId } = await getOwnerModel({ background });
    return `${provider} ${modelId}`;
};

describe("model routing", () => {
    test("sends each kind of ID to its provider", async () => {
        expect(await describeOwnerModel("chatgpt:gpt-x", false)).toBe("openai.responses gpt-x");
        expect(await describeOwnerModel("mistral-small-latest", false)).toBe("mistral.chat mistral-small-latest");
        expect(await describeOwnerModel("openai/gpt-x", true)).toBe("openrouter openai/gpt-x");
        expect(await supportsImages("chatgpt:gpt-x")).toBe(true);
    });

    test("uses the ChatGPT plan in the background only with consent", async () => {
        allowsBackground.mockResolvedValue(false);
        expect(await describeOwnerModel("chatgpt:gpt-x", true)).toBe("mistral.chat mistral-large-latest");
        allowsBackground.mockResolvedValue(true);
        expect(await describeOwnerModel("chatgpt:gpt-x", true)).toBe("openai.responses gpt-x");
    });

    test("keeps photo descriptions and voice notes on Mistral", async () => {
        // A fresh copy, as if the bot had started with this setting.
        Bun.env.DEFAULT_MODEL = "chatgpt:gpt-x";
        const fresh: typeof import("./models") = await import(`./models?${Date.now()}`);
        for (const models of [{ visionModel, voiceModel }, fresh]) {
            expect(models.visionModel.provider).toBe("mistral.chat");
            expect(models.voiceModel.provider).toBe("mistral.transcription");
        }
    });

    test("keeps guests on Mistral, and without a Mistral key gives them what automations get", async () => {
        const key = Bun.env.MISTRAL_API_KEY;
        try {
            Bun.env.DEFAULT_MODEL = "chatgpt:gpt-x";
            allowsBackground.mockResolvedValue(true);
            Bun.env.MISTRAL_API_KEY = "test-key";
            expect((await getGuestModel()).provider).toBe("mistral.chat");
            // On the Pi there was no Mistral key, so every friend's message failed.
            Bun.env.MISTRAL_API_KEY = "";
            expect((await getGuestModel()).provider).toBe("openai.responses");
        } finally {
            Bun.env.MISTRAL_API_KEY = key ?? "";
        }
    });

    test("doesn't switch to ChatGPT without a sign-in", async () => {
        Bun.env.DEFAULT_MODEL = "mistral-small-latest";
        getAccessToken.mockRejectedValue(new Error("You are not signed in"));
        await expect(selectModel("chatgpt:gpt-x")).rejects.toThrow("not signed in");
        expect(Bun.env.DEFAULT_MODEL).toBe("mistral-small-latest");
        expect(await selectModel("mistral-medium-latest")).toBe("Default model set to mistral-medium-latest");
    });
});

test("offers each Mistral chat model with tools once, by its -latest alias", () => {
    const chat = { completion_chat: true, function_calling: true };
    expect(mistralChatModels({
        data: [
            { id: "mistral-large-2512", aliases: ["mistral-large-latest"], capabilities: chat },
            { id: "mistral-large-latest", aliases: ["mistral-large-2512"], capabilities: chat },
            { id: "codestral-2508", capabilities: chat },
            { id: "mistral-embed", capabilities: { completion_chat: false, function_calling: false } },
            { id: "open-mistral-7b", deprecation: "2025-03-30", capabilities: chat },
        ],
    })).toEqual(["mistral-large-latest", "codestral-2508"]);
});
