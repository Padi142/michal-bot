import { isStepCount } from "ai";
import { db } from "./db/client";
import { getUserFriendRecord } from "./db/utils";
import { guestInstructions } from "./guest_persona";
import { createGuestTools, type GuestToolDeps } from "./guest_tools";
import { readMessage, withImage, type MessageMedia } from "./media";
import { getGuestModel } from "./models";
import { bot, sendText, sendTextToOwner } from "./telegram";
import { streamedText } from "./streamed_text";
import { formatViennaTime } from "./time_utils";

const CONTEXT_SIZE = 10;

type GuestMessage = { role: "user" | "assistant"; content: string };

const guestMessageHistory = new Map<number, GuestMessage[]>();

function addGuestMessage(chatId: number, message: GuestMessage): GuestMessage[] {
    const history = [...(guestMessageHistory.get(chatId) ?? []), message].slice(-CONTEXT_SIZE);
    guestMessageHistory.set(chatId, history);
    return history;
}

/** `findFriend` and `notifyOwner` are only replaced to try the handler with made-up input, without telling anyone. */
export async function generateResponseForGuest(
    chatId: number,
    userMessage: string,
    username: string,
    media?: MessageMedia,
    { findFriend = getUserFriendRecord, notifyOwner = sendTextToOwner }: {
        findFriend?: typeof getUserFriendRecord;
        notifyOwner?: GuestToolDeps["notifyOwner"];
    } = {},
): Promise<string> {
    const friend = await findFriend(chatId);

    if (!friend?.approved) {
        await notifyOwner(
            `@${username} (chat ID ${chatId}) is not an approved friend and wrote:\n${userMessage}`,
        );
    }

    // Strangers' photos and voice notes are ignored.
    const { text: content, image } = await readMessage(userMessage, friend?.approved ? media : undefined, {
        bot,
        acceptsImages: async () => true,
        showTranscript: (transcript) => sendText(chatId, transcript),
    });
    const messages = addGuestMessage(chatId, { role: "user", content: content || "(empty message)" });

    const text = await streamedText({
        model: await getGuestModel(),
        instructions: guestInstructions({ friend, username, now: formatViennaTime(new Date()) }),
        messages: withImage(messages, image),
        tools: createGuestTools(
            { chatId, username, friend },
            { database: db, notifyOwner, ownerChatId: Bun.env.OWNER_CHAT_ID?.trim() },
        ),
        stopWhen: isStepCount(10),
    });

    addGuestMessage(chatId, { role: "assistant", content: text });
    return text;
}
