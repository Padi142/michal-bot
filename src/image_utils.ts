import { generateText } from "ai";
import { visionModel } from "./models";
import { bot } from "./telegram";

/** Downloads the largest version of a Telegram photo. */
export async function downloadTelegramImage(photos: ReadonlyArray<{ fileId: string }>): Promise<Buffer> {
    const photo = photos.at(-1);
    if (!photo) {
        throw new Error("The message has no photo.");
    }

    const file = await bot.api.getFile({ file_id: photo.fileId });
    const response = await fetch(`https://api.telegram.org/file/bot${Bun.env.BOT_TOKEN}/${file.file_path}`);
    if (!response.ok) {
        throw new Error(`Telegram returned ${response.status} for the photo.`);
    }
    return Buffer.from(await response.arrayBuffer());
}

/** Describes an image as text. Throws on failure so an error is never mistaken for a description. */
export async function describeImage(image: Buffer, userPrompt?: string): Promise<string> {
    const { text } = await generateText({
        model: visionModel,
        messages: [{
            role: "user",
            content: [
                {
                    type: "text",
                    text: userPrompt || "Extract and describe all text from this image. If there's no text, describe what you see.",
                },
                { type: "file", mediaType: "image", data: image },
            ],
        }],
    });
    return text;
}
