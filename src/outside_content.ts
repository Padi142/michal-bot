import type { ModelMessage } from "ai";
import { z } from "zod";

/** Mark text in a user message that the owner may not have written. */
export const OUTSIDE_NOTES = {
    forwarded: "[Forwarded from someone else]",
    /** Stays in the history without the photo, so it has to be true in later turns as well. */
    photo: "[Photo attached, visible only in this turn]",
    describedPhoto: "[Photo, described by another model]",
    friends: "[Written by friends]",
};

/** db_crud calls that return text written by friends. */
const friendTableCall = z.object({ table: z.enum(["friends", "whatFriendsWantFromMe"]) });

/**
 * Tells whether a run has read text the owner didn't write, which could be trying to steer the
 * model. Old messages count because the assistant's own replies quote friends and web pages.
 */
export function hasReadOutsideContent(messages: ModelMessage[]): boolean {
    return messages.some(({ role, content }) => {
        const parts = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
        return parts.some((part) => {
            if (part.type === "text") {
                return role === "user" && Object.values(OUTSIDE_NOTES).some((note) => part.text.includes(note));
            }
            return part.type === "tool-call" && (
                ["webSearch", "runCode", "searchHistory"].includes(part.toolName)
                || (part.toolName === "db_crud" && friendTableCall.safeParse(part.input).success)
            );
        });
    });
}
