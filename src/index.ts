import { migrate } from "drizzle-orm/libsql/migrator";
import { InlineKeyboard } from "gramio";
import { parseApprovalCallback } from "./approvals";
import { db } from "./db/client";
import { getUserFriendRecord } from "./db/utils";
import { generateResponseForGuest } from "./guest_bot";
import { downloadTelegramImage } from "./image_utils";
import {
    clearOwnerContext,
    decideApproval,
    generateResponseForOwner,
    getOwnerContextStats,
    setOwnerContextSize,
} from "./main_bot";
import { createPiQuestionRelay } from "./pi_relay";
import { loadPiRelayConfig } from "./pi_relay/config";
import { createGramioPiRelayTelegram } from "./pi_relay/gramio";
import { initializeScheduler } from "./scheduler";
import { createLiveReplies } from "./streaming";
import {
    bot,
    isOwner,
    isOwnerChat,
    sendDraftToOwner,
    sendMarkdownToOwner,
    sendText,
    sendTextToOwner,
} from "./telegram";

const liveReplies = createLiveReplies({ sendDraft: sendDraftToOwner });

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Sends the assistant's reply to the owner, or the error if it failed. */
async function replyToOwner(reply: Promise<string>): Promise<void> {
    try {
        const text = await reply;
        // A run that paused for approval may have nothing to say besides the buttons.
        if (text.trim()) {
            await sendMarkdownToOwner(text);
        }
    } catch (error) {
        console.error("Error generating response for owner:", error);
        await sendTextToOwner(`Error: ${errorMessage(error)}`);
    }
}

bot.command("start", (context) => context.send("AHOJ! Jsi kamarád??"));

bot.command("model", async (context) => {
    if (!isOwner(context.chatId, context.senderId)) {
        return;
    }
    const modelName = context.text?.trim().split(/\s+/)[1];
    if (!modelName) {
        await context.send("Please provide a model name. Usage: /model <model_name>");
        return;
    }
    Bun.env.DEFAULT_MODEL = modelName;
    await context.send(`Default model set to ${modelName}`);
});

bot.command("contextsize", async (context) => {
    if (!isOwner(context.chatId, context.senderId)) {
        return;
    }
    const size = context.text?.trim().split(/\s+/)[1];
    if (!size) {
        const { contextSize, storedMessages } = getOwnerContextStats();
        await context.send(`Current context size is ${contextSize}. Stored messages: ${storedMessages}. Usage: /contextsize <number>`);
        return;
    }
    await context.send(setOwnerContextSize(Number(size)) ?? `Context size set to ${size}.`);
});

bot.command("clearcontext", async (context) => {
    if (!isOwner(context.chatId, context.senderId)) {
        return;
    }
    await context.send(`Context cleared. Removed ${clearOwnerContext()} stored message(s).`);
});

// Groups have no drafts and so no stop button. This works everywhere.
bot.command("stop", async (context) => {
    if (isOwner(context.chatId, context.senderId) && !liveReplies.stop()) {
        await context.send("Nothing to stop.");
    }
});

// The stop button on a draft. Only private chats have drafts, so the owner's chat means the owner.
bot.on("stopped_message_generation", (context) => {
    if (isOwnerChat(context.chat.id)) {
        liveReplies.stop(context.draftId);
    }
});

bot.on("message", async (context) => {
    if (piQuestionRelay) {
        const handled = await piQuestionRelay.handleMessage({
            chatId: String(context.chatId),
            userId: String(context.senderId ?? ""),
            messageId: context.id,
            replyToMessageId: context.replyMessage?.id,
            text: context.text,
            forwarded: context.forwardOrigin !== undefined,
        });
        if (handled) {
            return;
        }
    }

    if (context.text?.startsWith("/")) {
        return;
    }

    const { chatId } = context;
    const photos = context.photo ?? [];
    const message = context.text ?? context.caption ?? "";

    if (isOwner(chatId, context.senderId)) {
        await context.sendChatAction("typing");
        await replyToOwner((async () => generateResponseForOwner(
            message,
            photos.length > 0 ? await downloadTelegramImage(photos) : undefined,
            liveReplies.open,
        ))());
        return;
    }
    // Other members of an owner group are neither the owner nor guests.
    if (isOwnerChat(chatId)) {
        return;
    }

    try {
        await context.sendChatAction("typing");
        // Strangers' photos are ignored.
        const image = photos.length > 0 && (await getUserFriendRecord(chatId))?.approved
            ? await downloadTelegramImage(photos)
            : undefined;
        await sendText(chatId, await generateResponseForGuest(
            chatId,
            message,
            context.from?.username ?? "unknown",
            image,
        ));
    } catch (error) {
        console.error(`Error generating response for guest chatId=${chatId}:`, error);
        await context.send("Něco se pokazilo, zkus to prosím znovu.");
    }
});

bot.on("callback_query", async (context) => {
    const chatId = context.message?.chatId;

    if (!context.hasData()) {
        return;
    }
    if (context.data.startsWith("piq:")) {
        await piQuestionRelay?.handleCallback({
            callbackId: context.id,
            data: context.data,
            chatId: chatId === undefined ? undefined : String(chatId),
            userId: String(context.senderId),
            messageId: context.message?.id,
        });
        return;
    }

    const decision = parseApprovalCallback(context.data);
    if (!decision || !isOwner(chatId, context.senderId)) {
        await context.answer();
        return;
    }

    const outcome = await decideApproval(decision.id, decision.approved, liveReplies.open);
    const label = outcome.status === "resumed"
        ? decision.approved ? "✅ Approved" : "❌ Denied"
        : outcome.status === "expired" ? "⌛ Expired" : "Already decided";

    // The reply matters more than the button's look, so a failed edit must not stop it.
    const updateButtons = async () => {
        await context.answer(label);
        if (outcome.status !== "already_decided") {
            await context.editReplyMarkup(new InlineKeyboard().text(label, "decided"));
        }
    };
    await Promise.all([
        updateButtons().catch((error) => console.error("Could not update approval buttons:", error)),
        outcome.status === "resumed" ? replyToOwner(outcome.reply) : undefined,
    ]);
});

bot.onStart(async ({ info }) => {
    console.log(`✨ Bot ${info.username} was started!`);
    await initializeScheduler();
});

const piRelayConfig = loadPiRelayConfig(Bun.env);
const piQuestionRelay = piRelayConfig
    ? createPiQuestionRelay({
        database: db,
        telegram: createGramioPiRelayTelegram(bot),
        config: piRelayConfig,
    })
    : undefined;

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) {
        return;
    }
    shuttingDown = true;
    console.log(`Received ${signal}; shutting down.`);

    try {
        await piQuestionRelay?.stop();
        await bot.stop();
    } catch (error) {
        console.error("Error during shutdown:", error);
        process.exitCode = 1;
    }
}

process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
});
process.once("SIGINT", () => {
    void shutdown("SIGINT");
});

async function startApplication(): Promise<void> {
    try {
        await migrate(db, { migrationsFolder: "drizzle" });
        await bot.init();
        if (piQuestionRelay) {
            const relay = await piQuestionRelay.start();
            console.log(`Pi ask_user relay listening at ${relay.url}`);
        } else {
            console.log("Pi ask_user relay is disabled.");
        }
        // Otherwise Telegram keeps the previously requested update types, which may lack the stop button.
        await bot.start({ allowedUpdates: "strict" });
    } catch (error) {
        console.error("Failed to start bot:", error);
        await piQuestionRelay?.stop();
        process.exit(1);
    }
}

void startApplication();
