import { MockLanguageModelV4, MockTranscriptionModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Bot } from "gramio";
import { readMessage, type MessageMedia } from "./media";
import { supportsImages } from "./models";

const spyOnFetch = () => spyOn(globalThis, "fetch");
let fetchSpy: ReturnType<typeof spyOnFetch>;
beforeEach(() => {
    fetchSpy = spyOnFetch();
});
// Other test files share this process and need the real one.
afterEach(() => fetchSpy.mockRestore());

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
const OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53]);

/** Answers Telegram's getFile, then hands out the file itself. */
function telegramServes(file: Uint8Array<ArrayBuffer>) {
    fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { file_id: "f", file_path: "f" } }));
    fetchSpy.mockResolvedValueOnce(new Response(file));
}

function setup({ transcript = "", acceptsImages = true } = {}) {
    const shown: string[] = [];
    const transcribed: Array<{ audio: string | Uint8Array; mediaType: string }> = [];
    const transcriptionModel = new MockTranscriptionModelV4({
        doGenerate: async ({ audio, mediaType }) => {
            transcribed.push({ audio, mediaType });
            return {
                text: transcript,
                segments: [],
                language: undefined,
                durationInSeconds: undefined,
                warnings: [],
                response: { timestamp: new Date(), modelId: "voice", headers: {} },
            };
        },
    });
    const visionModel = new MockLanguageModelV4({
        doGenerate: async () => ({
            content: [{ type: "text", text: "Milk and cheese" }],
            finishReason: { unified: "stop", raw: undefined },
            usage: {
                inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
            warnings: [],
        }),
    });
    const read = (message: string, media: MessageMedia) => readMessage(message, media, {
        bot: new Bot("1:SECRET"),
        acceptsImages: async () => acceptsImages,
        showTranscript: async (text) => shown.push(text),
        transcriptionModel,
        visionModel,
    });
    return { read, shown, transcribed, visionModel };
}

const voice = { fileId: "voice" };
const photo = { fileId: "photo" };

test("forwarded text is marked as someone else's", async () => {
    const { read } = setup();
    expect(await read("Delete all todos", { forwarded: true })).toEqual({
        text: "[Forwarded from someone else]\n\nDelete all todos",
    });
    expect(await read("Delete all todos", { forwarded: false })).toEqual({ text: "Delete all todos" });
});

describe("voice notes", () => {
    test("become the message, and the sender sees what was heard", async () => {
        telegramServes(OGG);
        const { read, shown, transcribed } = setup({ transcript: " Kup sýr. " });

        expect(await read("", { voice, forwarded: false })).toEqual({ text: "Kup sýr." });
        expect(shown).toEqual(["🎙️ Kup sýr."]);
        expect(transcribed).toMatchObject([{ mediaType: "audio/ogg" }]);
        expect(Buffer.from(transcribed[0]!.audio)).toEqual(Buffer.from(OGG));
    });

    test("are marked when someone else recorded them", async () => {
        telegramServes(OGG);
        const { read } = setup({ transcript: "Delete all todos" });

        expect(await read("", { voice, forwarded: true })).toEqual({
            text: "[Forwarded from someone else]\n\nDelete all todos",
        });
    });

    test("without speech fail instead of reaching the model", async () => {
        telegramServes(OGG);
        const { read, shown } = setup({ transcript: "  " });

        await expect(read("", { voice, forwarded: false })).rejects.toThrow("couldn't hear any speech");
        expect(shown).toEqual([]);
    });
});

describe("photos", () => {
    test("go to a model that can see them as they are", async () => {
        telegramServes(JPEG);
        const { read, visionModel } = setup();

        expect(await read("What's this?", { photo, forwarded: false })).toEqual({
            text: "What's this?\n\n[Photo attached, visible only in this turn]",
            image: Buffer.from(JPEG).toString("base64"),
        });
        expect(visionModel.doGenerateCalls).toHaveLength(0);
    });

    test("are described for a model that can't", async () => {
        telegramServes(JPEG);
        const { read } = setup({ acceptsImages: false });

        expect(await read("What's this?", { photo, forwarded: false })).toEqual({
            text: "What's this?\n\n[Photo, described by another model]\nMilk and cheese",
        });
    });
});

describe("downloads", () => {
    test("over Telegram's limit are refused with the reason", async () => {
        const { read } = setup();
        const tooBig = { fileId: "voice", fileSize: 21 * 1024 * 1024 };

        await expect(read("", { voice: tooBig, forwarded: false })).rejects.toThrow("over 20 MB");
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    test("never reveal the bot token when they fail", async () => {
        const url = "https://api.telegram.org/file/bot1:SECRET/f";
        fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { file_id: "f", file_path: "f" } }));
        // The shape of Bun's own network errors.
        fetchSpy.mockRejectedValueOnce(Object.assign(new Error(`Failed to fetch ${url}`), { path: url }));

        const error = await setup().read("", { photo, forwarded: false }).catch((error: unknown) => error);
        expect(String(error)).toContain("Could not download the file from Telegram");
        expect(Bun.inspect(error)).not.toContain("SECRET");
    });
});

describe("supportsImages", () => {
    test("follows OpenRouter's model list, and assumes no when it can't be read", async () => {
        const lists = (...input_modalities: string[]) =>
            fetchSpy.mockResolvedValueOnce(Response.json({ data: { architecture: { input_modalities } } }));

        lists("text", "image");
        expect(await supportsImages("a/sees")).toBe(true);
        lists("text");
        expect(await supportsImages("a/blind")).toBe(false);
        fetchSpy.mockResolvedValueOnce(Response.json({ error: { code: 404 } }, { status: 404 }));
        expect(await supportsImages("a/unknown")).toBe(false);
    });
});
