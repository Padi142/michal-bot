import { InlineKeyboard, type Bot } from "gramio";
import type { PiRelayTelegram, TelegramQuestion } from ".";

export function createGramioPiRelayTelegram(bot: Bot): PiRelayTelegram {
    return {
        async sendQuestion(question: TelegramQuestion) {
            const keyboard = new InlineKeyboard().columns(1);
            for (const button of question.buttons) {
                keyboard.text(button.text, button.callbackData);
            }

            const result = await bot.api.sendMessage({
                chat_id: question.chatId,
                text: question.text,
                reply_markup: keyboard,
            });
            return { messageId: result.message_id };
        },

        async sendCustomPrompt(input) {
            const result = await bot.api.sendMessage({
                chat_id: input.chatId,
                text: "Reply to this message with your custom answer (maximum 4,000 characters).",
                reply_parameters: {
                    message_id: input.replyToMessageId,
                },
                reply_markup: {
                    force_reply: true,
                    input_field_placeholder: "Type your answer…",
                },
            });
            return { messageId: result.message_id };
        },

        async sendNotice(input) {
            await bot.api.sendMessage({
                chat_id: input.chatId,
                text: input.text,
                ...(input.replyToMessageId === undefined
                    ? {}
                    : {
                        reply_parameters: {
                            message_id: input.replyToMessageId,
                        },
                    }),
            });
        },

        async editQuestion(input) {
            await bot.api.editMessageText({
                chat_id: input.chatId,
                message_id: input.messageId,
                text: input.text,
                reply_markup: {
                    inline_keyboard: [],
                },
            });
        },

        async answerCallback(input) {
            await bot.api.answerCallbackQuery({
                callback_query_id: input.callbackId,
                text: input.text,
                show_alert: input.showAlert,
            });
        },
    };
}
