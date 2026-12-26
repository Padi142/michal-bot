import { Bot, InlineKeyboard, MediaUpload, TelegramError } from "gramio";
import { withRetries } from "gramio/utils";
import { RICH_MESSAGE_LIMIT, sendFormatted, toRichHtml } from "./rich_text";
import type { Draft } from "./streaming";
import type { BoardMessages } from "./task_board";
import { splitMessage, TELEGRAM_MESSAGE_LIMIT } from "./text_utils";

export const bot = new Bot(Bun.env.BOT_TOKEN!)
    // Telegram fetches a link to preview it, so a link could carry private data out without a tap.
    .preRequest("sendMessage", (context) => {
        context.params.link_preview_options = { is_disabled: true };
        return context;
    });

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

/** Sends text of any length exactly as it is. Waits out rate limits and throws if Telegram rejects any part. */
export async function sendText(
    chatId: number | string,
    text: string,
    options: { keyboard?: InlineKeyboard; code?: boolean; onSent?(id: number): void } = {},
): Promise<{ messageId: number }> {
    const chunks = splitMessage(text);
    let messageId = 0;

    for (const [index, chunk] of chunks.entries()) {
        const isLast = index === chunks.length - 1;
        const message = await withRetries(() => bot.api.sendMessage({
            chat_id: chatId,
            text: chunk,
            // An entity needs no escaping, unlike MarkdownV2.
            ...(options.code ? { entities: [{ type: "pre", offset: 0, length: chunk.length }] } : {}),
            ...(isLast && options.keyboard ? { reply_markup: options.keyboard } : {}),
        }));
        messageId = message.message_id;
        options.onSent?.(messageId);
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

/** Uploads a picture that isn't on the internet. */
export const sendPhotoToOwner = (image: Buffer<ArrayBuffer>, caption: string) => bot.api.sendPhoto({
    chat_id: getOwnerChatId(),
    photo: MediaUpload.buffer(image, "screenshot.jpg"),
    caption,
});

/** Puts buttons under a message that is already sent. */
export const addButtons = (messageId: number, keyboard: InlineKeyboard) =>
    bot.api.editMessageReplyMarkup({ chat_id: getOwnerChatId(), message_id: messageId, reply_markup: keyboard });

/** Takes the buttons off a message that no longer needs an answer. */
export const removeButtons = (messageId: number) => bot.api.editMessageReplyMarkup({ chat_id: getOwnerChatId(), message_id: messageId });

/** Telegram's description of a failed request, such as "Bad Request: message to edit not found". */
const failedWith = (error: unknown, description: string) =>
    error instanceof TelegramError && !error.payload?.retry_after && error.message.includes(description);

/** The silent, pinned message that lists the unfinished background tasks. */
export const taskBoardMessages: BoardMessages = {
    async send(text) {
        const chatId = getOwnerChatId();
        const message = await withRetries(() => bot.api.sendMessage({ chat_id: chatId, text, disable_notification: true }));
        // Pinning needs admin rights in a group, and the list is useful without it.
        await bot.api.pinChatMessage({ chat_id: chatId, message_id: message.message_id, disable_notification: true })
            .catch((error) => console.error("Could not pin the task board:", error instanceof Error ? error.message : error));
        return message.message_id;
    },
    async edit(messageId, text) {
        try {
            await bot.api.editMessageText({ chat_id: getOwnerChatId(), message_id: messageId, text });
            return true;
        } catch (error) {
            // After a restart the text can be the same.
            if (failedWith(error, "message is not modified")) {
                return true;
            }
            if (failedWith(error, "message to edit not found")) {
                return false;
            }
            throw error;
        }
    },
    async remove(messageId) {
        const chatId = getOwnerChatId();
        try {
            await bot.api.deleteMessage({ chat_id: chatId, message_id: messageId });
        } catch (error) {
            if (!failedWith(error, "message")) {
                throw error;
            }
            // Gone already, or too old for a bot to delete. Then it at least stops looking current.
            await bot.api.unpinChatMessage({ chat_id: chatId, message_id: messageId }).catch(() => {});
            await bot.api.editMessageText({ chat_id: chatId, message_id: messageId, text: "No background tasks are running." })
                .catch(() => {});
        }
    },
};

export const sendTextToOwner = (text: string, options?: Parameters<typeof sendText>[2]) =>
    sendText(getOwnerChatId(), text, options);

/** Sends the assistant's own words. Everything that must arrive exactly as written uses `sendTextToOwner`. */
export const sendMarkdownToOwner = (markdown: string, onSent?: (id: number) => void) =>
    sendFormatted(markdown, {
        sendRich: async (html) => {
            const message = await withRetries(() => bot.api.sendRichMessage({
                chat_id: getOwnerChatId(),
                rich_message: { html },
            }));
            onSent?.(message.message_id);
        },
        sendPlain: (text) => sendTextToOwner(text, { onSent }),
    });

/** Shows a reply that is still being written, with a stop button. */
export async function sendDraftToOwner(draftId: number, { text, status }: Draft): Promise<void> {
    const chatId = Number(getOwnerChatId());
    // Telegram only supports drafts in private chats. Groups have negative IDs.
    if (chatId < 0) {
        return;
    }

    const draft = { chat_id: chatId, draft_id: draftId, can_stop: true, keep_on_stop: true };
    const thinking = status ? `<tg-thinking>${Bun.escapeHTML(status)}</tg-thinking>` : "";
    try {
        await bot.api.sendRichMessageDraft({
            ...draft,
            rich_message: { html: toRichHtml(text.slice(-RICH_MESSAGE_LIMIT)) + thinking },
        });
    } catch (error) {
        if (error instanceof TelegramError && error.payload?.retry_after) {
            throw error;
        }
        await bot.api.sendMessageDraft({
            ...draft,
            text: [text, status].filter(Boolean).join("\n\n").slice(-TELEGRAM_MESSAGE_LIMIT),
        });
    }
}
