import type { ModelMessage } from "ai";
import { z } from "zod";

/** Mark text in a user message that someone else wrote. */
export const OUTSIDE_NOTES = {
    forwarded: "[Forwarded from someone else]",
    friends: "[Written by friends]",
};

/** db_crud calls that return text written by friends. */
const friendTableCall = z.object({ table: z.enum(["friends", "whatFriendsWantFromMe"]) });
/** Without internet, code can only return what the run already knew. */
const onlineCodeCall = z.object({ internet: z.literal(true) });

/**
 * Tells whether a run has read text from someone else, which could be trying to steer the model.
 * Old messages count because the assistant's own replies quote friends and web pages.
 */
export function hasReadOutsideContent(messages: ModelMessage[]): boolean {
    return messages.some(({ role, content }) => {
        const parts = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
        return parts.some((part) => {
            if (part.type === "text") {
                return role === "user" && Object.values(OUTSIDE_NOTES).some((note) => part.text.includes(note));
            }
            return part.type === "tool-call" && (
                ["webSearch", "searchHistory"].includes(part.toolName)
                || (part.toolName === "runCode" && onlineCodeCall.safeParse(part.input).success)
                || (part.toolName === "db_crud" && friendTableCall.safeParse(part.input).success)
            );
        });
    });
}

/**
 * The auto-approve rule: an action goes ahead on its own while only the owner's words are behind it,
 * and needs a tap once someone else's could be.
 */
export const askAfterOutsideContent = (_input: unknown, { messages }: { messages: ModelMessage[] }) =>
    hasReadOutsideContent(messages) ? "user-approval" as const : undefined;
