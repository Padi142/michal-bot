import { migrate } from "drizzle-orm/libsql/migrator";
import { InlineKeyboard } from "gramio";
import { parseApprovalCallback } from "./approvals";
import { handleBriefCommand } from "./brief";
import { commandMenus, describeCommands } from "./commands";
import { describeContextUsage } from "./context";
import { db } from "./db/client";
import { parseFollowUpCallback } from "./follow_ups";
import { getUserFriendRecord } from "./db/utils";
import { generateResponseForGuest } from "./guest_bot";
import { replyToGuest } from "./guest_reply";
import {
    clearOwnerContext,
    decideApproval,
    endLostForms,
    finishMcpSignIn,
    generateResponseForOwner,
    measureOwnerContext,
    runAutomation,
    taskAgent,
} from "./main_bot";
import { parsePastedAnswer, serveCallback } from "./mcp/sign_in";
import { modelPicker, parseModelCallback } from "./model_picker";
import { listModelChoices, selectModel } from "./models";
import { createPiQuestionRelay } from "./pi_relay";
import { loadPiRelayConfig } from "./pi_relay/config";
import { createGramioPiRelayTelegram } from "./pi_relay/gramio";
import { NOT_ENTERED } from "./secrets/requests";
import { createFormRoutes } from "./secrets/server";
import type { OwnerReply } from "./scheduler";
import { createLiveReplies } from "./streaming";
import {
    bot,
    isOwner,
    isOwnerChat,
    sendDraftToOwner,
    sendText,
    sendTextToOwner,
} from "./telegram";
import {
    backgroundTasks,
    browserSessions,
    deliverOwnerReply,
    followUps,
    ownerHistory,
    privateInputProblem,
    publicUrl,
    quiz,
    savedSecrets,
    scheduler,
    secretRequests,
    watches,
} from "./tools";

const liveReplies = createLiveReplies({ sendDraft: sendDraftToOwner });

/** One button per row, as the quiz lays them out. */
function quizKeyboard(buttons: Array<{ text: string; data: string }>) {
    const keyboard = new InlineKeyboard();
    for (const button of buttons) {
        keyboard.text(button.text, button.data).row();
    }
    return keyboard;
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Sends the assistant's reply to the owner, or the error if it failed. */
async function replyToOwner(reply: Promise<string | OwnerReply>): Promise<void> {
    try {
        const result = await reply;
        if (typeof result === "string") {
            await sendTextToOwner(result);
            return;
        }
        const { text, historyId } = result;
        // A run that paused for approval may have nothing to say besides the buttons.
        if (text.trim()) {
            await deliverOwnerReply(text, historyId);
        }
    } catch (error) {
        console.error("Error generating response for owner:", error);
        await sendTextToOwner(`Error: ${errorMessage(error)}`);
    }
}

bot.command("start", (context) => context.send("AHOJ! Jsi kamarád??"));

// The cheese quiz, for approved friends. The owner writes the quizzes in the chat instead.
bot.command("quiz", async (context) => {
    await context.send(isOwner(context.chatId, context.senderId)
        ? "Kvízy píšeš ty: napiš mi otázku, čtyři odpovědi a tu správnou."
        : await quiz.subscribe(context.chatId, context.from?.username));
});

bot.command("unquiz", async (context) => {
    await context.send(await quiz.unsubscribe(context.chatId));
});

bot.command("score", async (context) => {
    await context.send(await quiz.scoreboard());
});

bot.command("help", (context) => context.send(describeCommands(isOwner(context.chatId, context.senderId))));

bot.command("context", async (context) => {
    if (!isOwner(context.chatId, context.senderId)) {
        return;
    }
    try {
        await context.send(describeContextUsage(await measureOwnerContext()));
    } catch (error) {
        await context.send(`Could not measure the context: ${errorMessage(error)}`);
    }
});

bot.command("model", async (context) => {
    if (!isOwner(context.chatId, context.senderId)) {
        return;
    }
    const modelName = context.text?.trim().split(/\s+/)[1];
    if (!modelName) {
        const choices = await listModelChoices();
        await sendTextToOwner(
            `Current model: ${choices.current}\nPick one, or send /model <name> for any other, such as an OpenRouter provider/model.`,
            { keyboard: modelPicker(choices) },
        );
        return;
    }
    await replyToOwner(selectModel(modelName));
});

bot.command("contextsize", async (context) => {
    if (!isOwner(context.chatId, context.senderId)) {
        return;
    }
    const size = context.text?.trim().split(/\s+/)[1];
    if (!size) {
        const { contextSize, storedMessages } = await ownerHistory.getStats();
        await context.send(`History budget: ${contextSize} estimated tokens. Chat messages since /clearcontext: ${storedMessages}. Usage: /contextsize <tokens>. /context shows how much is in use.`);
        return;
    }
    await context.send(ownerHistory.setContextSize(Number(size)) ?? `History budget set to ${size} estimated tokens.`);
});

bot.command("clearcontext", async (context) => {
    if (!isOwner(context.chatId, context.senderId)) {
        return;
    }
    const archived = await clearOwnerContext();
    await context.send(
        `Started a fresh context without the previous ${archived} message(s). `
        + `I can still search them if you ask, and I keep the facts I remember about you.`,
    );
});

bot.command("brief", async (context) => {
    if (!isOwner(context.chatId, context.senderId)) {
        return;
    }
    await replyToOwner(handleBriefCommand(context.text?.trim().split(/\s+/)[1], scheduler));
});

bot.command("followups", async (context) => {
    if (isOwner(context.chatId, context.senderId)) {
        await context.sendChatAction("typing");
        // As a reply, so that an empty one (the report already went out) sends nothing.
        await replyToOwner(followUps.handleCommand(context.text?.trim().split(/\s+/)[1]).then((text) => ({ text })));
    }
});

// Commands skip the queue of the owner's turns, so these answer even while a reply is being written.
bot.command("tasks", async (context) => {
    if (isOwner(context.chatId, context.senderId)) {
        await replyToOwner(backgroundTasks.describeTasks());
    }
});

bot.command("cancel", async (context) => {
    if (isOwner(context.chatId, context.senderId)) {
        await replyToOwner(backgroundTasks.handleCancelCommand(context.text?.trim().split(/\s+/)[1]));
    }
});

bot.command("secrets", async (context) => {
    if (isOwner(context.chatId, context.senderId)) {
        const [, action, argument] = context.text?.trim().split(/\s+/) ?? [];
        await replyToOwner(savedSecrets?.handleCommand(action, argument)
            ?? Promise.resolve("Nothing can be saved, because SECRETS_KEY is not set."));
    }
});

bot.command("browser", async (context) => {
    if (isOwner(context.chatId, context.senderId)) {
        const action = context.text?.trim().split(/\s+/)[1];
        await replyToOwner(browserSessions.handleCommand(action));
    }
});

/** Resumes the run that a form belongs to, without waiting for its reply. */
async function answerForm(approvalId: string, approved: boolean, reason?: string): Promise<boolean> {
    const outcome = await decideApproval(approvalId, approved, { openLive: liveReplies.open, reason });
    if (outcome.status === "resumed") {
        void replyToOwner(outcome.reply);
    }
    return outcome.status === "resumed";
}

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
    // Before anything else, because this address contains a one-time code that nobody else may see.
    const signInAnswer = isOwner(context.chatId, context.senderId) && parsePastedAnswer(context.text);
    if (signInAnswer) {
        await context.sendChatAction("typing");
        if (await finishMcpSignIn(signInAnswer) === "unknown") {
            await context.send("That sign-in link is no longer valid. Ask me for a new one.");
        }
        return;
    }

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
    const message = context.text ?? context.caption ?? "";
    const media = {
        // Telegram lists the sizes of a photo from smallest to largest.
        photo: context.photo?.at(-1),
        voice: context.voice,
        forwarded: context.forwardOrigin !== undefined,
    };

    if (isOwner(chatId, context.senderId)) {
        await context.sendChatAction("typing");
        const target = context.replyMessage;
        const role = isOwner(chatId, target?.from?.id) ? "user"
            : bot.info && target?.from?.id === bot.info.id ? "assistant" : undefined;
        await replyToOwner(generateResponseForOwner(message, media, liveReplies.open, {
            messageId: context.id,
            replyTo: target && target.chat.id === chatId ? {
                id: target.id,
                original: role && target.text && !parsePastedAnswer(target.text)
                    ? { role, text: target.text, sentAt: target.createdAt * 1_000 }
                    : undefined,
            } : undefined,
        }));
        return;
    }
    // Other members of an owner group are neither the owner nor guests.
    if (isOwnerChat(chatId)) {
        return;
    }

    // Right after a friend asked to send a quiz reaction, their message becomes its draft instead of chat.
    const reaction = context.text && !media.photo && !media.voice ? await quiz.captureReaction(chatId, context.text) : undefined;
    if (reaction) {
        await bot.api.sendMessage({ chat_id: chatId, text: reaction.text, reply_markup: quizKeyboard(reaction.buttons) })
            .catch((error) => console.error("Could not show a quiz reaction preview:", errorMessage(error)));
        return;
    }

    const username = context.from?.username ?? "unknown";
    await context.sendChatAction("typing").catch(() => {});
    await replyToGuest({ username, message }, {
        generate: () => generateResponseForGuest(chatId, message, username, media),
        send: (text) => sendText(chatId, text),
        notifyOwner: (text) => sendTextToOwner(text),
        findFriend: () => getUserFriendRecord(chatId),
    });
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

    if (context.data.startsWith("quiz:")) {
        const { toast, edit } = await quiz.answer(context.data, { senderId: context.senderId, chatId });
        await context.answer(toast).catch(() => {});
        // The answer is saved, so the message only shows it. A failed edit is just logged.
        if (edit) {
            await bot.api.editMessageText({ chat_id: edit.chatId, message_id: edit.messageId, text: edit.text, reply_markup: quizKeyboard(edit.buttons) })
                .catch((error) => console.error("Could not show the quiz answer:", errorMessage(error)));
        }
        return;
    }
    // Sending a quiz reaction to the owner: asking to, then Send or Cancel under its preview.
    if (context.data.startsWith("quizr:")) {
        const who = { senderId: context.senderId, chatId };
        if (/^quizr:\d+$/.test(context.data)) {
            const { toast, reply } = await quiz.startReaction(context.data, who);
            await context.answer(toast).catch(() => {});
            if (reply && chatId !== undefined) {
                await sendText(chatId, reply).catch((error) => console.error("Could not ask for a quiz reaction:", errorMessage(error)));
            }
            return;
        }
        const { toast, edit } = await quiz.decideReaction(context.data, who);
        await context.answer(toast).catch(() => {});
        if (edit && chatId !== undefined && context.message) {
            await bot.api.editMessageText({ chat_id: chatId, message_id: context.message.id, text: edit }).catch(() => {});
        }
        return;
    }

    const pickedModel = parseModelCallback(context.data);
    if (pickedModel !== undefined) {
        if (!isOwner(chatId, context.senderId)) {
            await context.answer();
            return;
        }
        await Promise.all([
            context.answer().catch((error) => console.error("Could not answer the model picker:", error)),
            replyToOwner(selectModel(pickedModel)),
        ]);
        // The checkmark follows a successful switch. Only a convenience, so a failed edit is just logged.
        const choices = await listModelChoices();
        if (choices.current === pickedModel) {
            await context.editReplyMarkup(modelPicker(choices))
                .catch((error) => console.error("Could not update the model picker:", error));
        }
        return;
    }

    const feedback = parseFollowUpCallback(context.data);
    if (feedback) {
        if (!isOwner(chatId, context.senderId)) {
            await context.answer();
            return;
        }
        const label = await followUps.giveFeedback(feedback.checkId, feedback.vote);
        // The feedback is saved, which is what matters, so the button's look is only a convenience.
        await context.answer(label ?? "Already noted").catch(() => {});
        if (label) {
            await context.editReplyMarkup(new InlineKeyboard().text(label, "decided"))
                .catch((error) => console.error("Could not update follow-up buttons:", error));
        }
        return;
    }

    const decision = parseApprovalCallback(context.data);
    if (!decision || !isOwner(chatId, context.senderId)) {
        await context.answer();
        return;
    }

    const outcome = await decideApproval(decision.id, decision.approved, { openLive: liveReplies.open });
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

bot.onStart(({ info }) => {
    console.log(`✨ Bot ${info.username} was started!`);
    // The menu Telegram shows next to the text field. A failure only costs the menu.
    const ownerChatId = Bun.env.OWNER_CHAT_ID?.trim();
    if (ownerChatId) {
        void Promise.all(commandMenus(ownerChatId, Bun.env.OWNER_USER_ID?.trim() || undefined)
            .map((menu) => bot.api.setMyCommands(menu)))
            .catch((error) => console.error("Could not set the command menu:", errorMessage(error)));
    }
});

const piRelayConfig = loadPiRelayConfig(Bun.env);
const piQuestionRelay = piRelayConfig
    ? createPiQuestionRelay({
        database: db,
        telegram: createGramioPiRelayTelegram(bot),
        config: piRelayConfig,
    })
    : undefined;

let callbackServer: ReturnType<typeof serveCallback> | undefined;

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) {
        return;
    }
    shuttingDown = true;
    console.log(`Received ${signal}; shutting down.`);

    try {
        scheduler.stop();
        followUps.stop();
        watches.stop();
        secretRequests.stop();
        // Before the browsers close, so that a task ends as cut off instead of failed.
        backgroundTasks.shutDown();
        await browserSessions.closeAll();
        await piQuestionRelay?.stop();
        await callbackServer?.stop();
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
        if (publicUrl) {
            callbackServer = serveCallback(finishMcpSignIn, undefined,
                privateInputProblem ? {} : createFormRoutes(secretRequests, publicUrl));
            console.log(`Listening for MCP sign-ins on port ${callbackServer.port}`);
        }
        // Before any message can come in, and here rather than in onStart, which gramio doesn't wait for.
        await scheduler.start(runAutomation);
        await followUps.start(runAutomation);
        // After the scheduler, which keeps results that can't be sent yet.
        await backgroundTasks.start(taskAgent);
        // After the tasks, because results are followed up in one.
        await watches.start();
        secretRequests.begin(answerForm);
        console.log(privateInputProblem ? `Private input is off: ${privateInputProblem}` : "Private input is on.");
        await endLostForms((id) => answerForm(id, false, NOT_ENTERED));
        // Otherwise Telegram keeps the previously requested update types, which may lack the stop button.
        await bot.start({ allowedUpdates: "strict" });
    } catch (error) {
        console.error("Failed to start bot:", error);
        scheduler.stop();
        followUps.stop();
        watches.stop();
        await piQuestionRelay?.stop();
        process.exit(1);
    }
}

void startApplication();
