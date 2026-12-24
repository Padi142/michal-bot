import { Bot, InlineKeyboard } from "gramio";
import { splitMessage } from "./text_utils";

export const bot = new Bot(Bun.env.BOT_TOKEN!);

export function getOwnerChatId(): string {
    const chatId = Bun.env.OWNER_CHAT_ID?.trim();
    if (!chatId) {
        throw new Error("OWNER_CHAT_ID is not set.");
    }
    return chatId;
}

export function isOwnerChat(chatId: number | string | undefined): boolean {
    return String(chatId) === getOwnerChatId();
}

/** The owner chat can be a group, so the sender has to be the owner as well. */
export function isOwner(chatId: number | string | undefined, userId: number | string | undefined): boolean {
    const ownerUserId = Bun.env.OWNER_USER_ID?.trim() || getOwnerChatId();
    return isOwnerChat(chatId) && String(userId) === ownerUserId;
}

/** Sends text of any length. Throws if Telegram rejects any part of it. */
export async function sendText(
    chatId: number | string,
    text: string,
    options: { keyboard?: InlineKeyboard; code?: boolean } = {},
): Promise<{ messageId: number }> {
    const chunks = splitMessage(text);
    let messageId = 0;

    for (const [index, chunk] of chunks.entries()) {
        const isLast = index === chunks.length - 1;
        const message = await bot.api.sendMessage({
            chat_id: chatId,
            text: chunk,
            // An entity needs no escaping, unlike MarkdownV2.
            ...(options.code ? { entities: [{ type: "pre", offset: 0, length: chunk.length }] } : {}),
            ...(isLast && options.keyboard ? { reply_markup: options.keyboard } : {}),
        });
        messageId = message.message_id;
    }

    return { messageId };
}

export async function sendImage(
    chatId: number | string,
    imageUrl: string,
    caption?: string,
): Promise<{ messageId: number }> {
    const message = await bot.api.sendPhoto({ chat_id: chatId, photo: imageUrl, caption });
    return { messageId: message.message_id };
}

export const sendTextToOwner = (text: string, options?: Parameters<typeof sendText>[2]) =>
    sendText(getOwnerChatId(), text, options);
