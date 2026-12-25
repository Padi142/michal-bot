import { parseSecretsKey } from "./saved";

/**
 * Tells why private input can't be offered safely here, or undefined if it can. Each of these would put
 * values in reach of the model's code, a log or a network, so there is no fallback.
 */
export function findUnsafeSetup(
    env: Record<string, string | undefined>,
    { hasPublicUrl, uid }: { hasPublicUrl: boolean; uid: number | undefined },
): string | undefined {
    const ownerChat = env.OWNER_CHAT_ID?.trim() ?? "";
    const owner = env.OWNER_USER_ID?.trim() || ownerChat;
    if (!hasPublicUrl) {
        return "PUBLIC_URL is not set, so there is no secure page to enter it on.";
    }
    if (!/^\d+$/.test(ownerChat) || owner !== ownerChat) {
        return "Telegram only offers such forms in a private chat, and the owner chat is a group.";
    }
    if (uid !== 0) {
        return "Code that the assistant runs has the same rights as the bot here, so it could read what is entered. Run the bot from its Docker image.";
    }
    if (/\bpw\b|playwright|\*/.test(env.DEBUG ?? "") || env.PWDEBUG || env.BUN_CONFIG_VERBOSE_FETCH) {
        return "Debug logging is on (DEBUG, PWDEBUG or BUN_CONFIG_VERBOSE_FETCH), which would log what is entered.";
    }
    if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
        return "NODE_TLS_REJECT_UNAUTHORIZED turns off the check that a server is who it says it is.";
    }
}

/** The key for saved values, or undefined if saving isn't set up. */
export function loadSecretsKey({ SECRETS_KEY, BOT_TOKEN }: Record<string, string | undefined>) {
    if (SECRETS_KEY && SECRETS_KEY.trim() === BOT_TOKEN?.trim()) {
        throw new Error("SECRETS_KEY must be a key of its own, not the bot token.");
    }
    return parseSecretsKey(SECRETS_KEY);
}
