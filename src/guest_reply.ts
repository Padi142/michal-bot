import { UnreadableMediaError } from "./media";

/** What the guest handler needs, so that it can be tried without Telegram or the database. */
export interface GuestReplyDeps {
    generate(): Promise<string>;
    send(text: string): Promise<unknown>;
    notifyOwner(text: string): Promise<unknown>;
    /** Only approved friends' messages are passed on when a reply fails: strangers' messages already reach the owner. */
    findFriend(): Promise<{ name: string; approved: boolean } | undefined>;
}

export const GUEST_FAILURE = "Něco se pokazilo, zkus to prosím znovu.";
const UNREADABLE_MEDIA = "Tohle nepřečtu. Buď v hlasovce není nic slyšet, nebo má soubor přes 20 MB.";

/**
 * Answers a friend or a stranger. When that fails, the guest gets a short apology without the error, and the owner
 * hears of it with a friend's message, which would otherwise be lost: the owner never sees these chats.
 */
export async function replyToGuest({ username, message }: { username: string; message: string }, deps: GuestReplyDeps): Promise<void> {
    try {
        await deps.send(await deps.generate());
    } catch (error) {
        const kind = error instanceof Error ? error.name : typeof error;
        // Provider errors can quote the request, so only the kind is logged.
        console.error(`Could not answer @${username}: ${kind}`);
        const unreadable = error instanceof UnreadableMediaError;
        await deps.send(unreadable ? UNREADABLE_MEDIA : GUEST_FAILURE).catch(() => console.error(`Could not tell @${username} that it failed.`));
        if (unreadable) {
            return;
        }
        const friend = await deps.findFriend().catch(() => undefined);
        const who = friend ? `${friend.name} (@${username})` : `@${username}`;
        await deps.notifyOwner([
            `⚠️ I couldn't answer ${who} (${kind}). They got "${GUEST_FAILURE}"`,
            ...(friend?.approved && message.trim() ? [`They wrote:\n${message}`] : []),
        ].join("\n\n")).catch(() => console.error("Could not tell the owner about a failed guest reply."));
    }
}
