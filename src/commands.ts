import type { TelegramBotCommand, TelegramBotCommandScope } from "gramio";

/** Every Telegram command, for /help and the command menu. Owner commands only answer the owner. */
export const COMMANDS = [
    { command: "help", description: "List the commands", usage: ["/help"], owner: false },
    { command: "start", description: "Say hello", usage: ["/start"], owner: false },
    { command: "quiz", description: "Join the cheese quiz (approved friends)", usage: ["/quiz"], owner: false },
    { command: "unquiz", description: "Leave the cheese quiz", usage: ["/unquiz"], owner: false },
    { command: "score", description: "Cheese quiz leaderboard", usage: ["/score"], owner: false },
    { command: "context", description: "How full the conversation context is", usage: ["/context"], owner: true },
    { command: "contextsize", description: "Show or set the history budget", usage: ["/contextsize", "/contextsize 150000"], owner: true },
    { command: "clearcontext", description: "Start a fresh conversation", usage: ["/clearcontext"], owner: true },
    { command: "model", description: "Show or switch the model", usage: ["/model", "/model mistral-large-latest"], owner: true },
    { command: "stop", description: "Stop the reply being written", usage: ["/stop"], owner: true },
    { command: "tasks", description: "List background tasks", usage: ["/tasks"], owner: true },
    { command: "cancel", description: "Cancel a background task", usage: ["/cancel 3"], owner: true },
    { command: "followups", description: "What I follow up on by myself", usage: ["/followups", "/followups now"], owner: true },
    { command: "brief", description: "Daily morning brief", usage: ["/brief 08:00", "/brief off", "/brief"], owner: true },
    { command: "secrets", description: "Saved passwords and keys", usage: ["/secrets", "/secrets revoke 2", "/secrets revoke all"], owner: true },
    { command: "browser", description: "My browser's tabs, or sign it out of everything", usage: ["/browser", "/browser forget"], owner: true },
] as const;

const availableTo = (isOwner: boolean) => COMMANDS.filter((entry) => isOwner || !entry.owner);

/** The reply to /help: what the caller can use, with examples. */
export function describeCommands(isOwner: boolean): string {
    return availableTo(isOwner)
        .map(({ description, usage }) => `${usage.join(" · ")}\n  ${description}`)
        .join("\n");
}

/** Telegram's command menus: the short one for everyone, the whole one for the owner only. */
export function commandMenus(ownerChatId: string, ownerUserId = ownerChatId): Array<{ scope: TelegramBotCommandScope; commands: TelegramBotCommand[] }> {
    const menu = (isOwner: boolean) => availableTo(isOwner).map(({ command, description }) => ({ command, description }));
    // In a group, only the owner gets the owner's menu.
    const owner: TelegramBotCommandScope = ownerUserId === ownerChatId
        ? { type: "chat", chat_id: ownerChatId }
        : { type: "chat_member", chat_id: ownerChatId, user_id: Number(ownerUserId) };
    return [{ scope: { type: "default" }, commands: menu(false) }, { scope: owner, commands: menu(true) }];
}
