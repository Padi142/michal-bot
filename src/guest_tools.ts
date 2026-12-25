import { tool, type ToolSet } from "ai";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { friends, whatFriendsWantFromMe } from "./db/schema";
import type { Database } from "./db/client";

export interface Guest {
    /** Both come from Telegram, never from the model, so a guest can't pose as someone else. */
    chatId: number;
    username: string;
    friend: typeof friends.$inferSelect | undefined;
}

/** Tools for one guest. Someone who isn't an approved friend can only ask to become one. */
export function createGuestTools(
    { chatId, username, friend }: Guest,
    { database, notifyOwner }: { database: Database; notifyOwner(text: string): Promise<unknown> },
): ToolSet {
    if (!friend) {
        return {
            createFriendRequest: tool({
                description: "Ask the owner to add the current user as a friend.",
                inputSchema: z.object({
                    name: z.string().describe("The user's name."),
                }),
                execute: async ({ name }) => {
                    // Checked inside the insert, because two messages can arrive at the same time.
                    const [request] = await database.insert(friends)
                        .select(sql`SELECT NULL, ${name}, ${chatId}, ${username}, 0, NULL, CURRENT_DATE
                            WHERE NOT EXISTS (SELECT 1 FROM ${friends} WHERE ${eq(friends.chatId, chatId)})`)
                        .returning();
                    if (!request) {
                        return { error: "This user has already asked." };
                    }
                    await notifyOwner(`New friend request:\nName: ${name}\nHandle: @${username}\nChat ID: ${chatId}`);
                    return { success: true };
                },
            }),
        };
    }

    if (!friend.approved) {
        return {};
    }

    return {
        createRequest: tool({
            description: "Pass a request from the current user to the owner, such as a reminder or something the owner owes them.",
            inputSchema: z.object({
                requestText: z.string().describe("The text of the request."),
            }),
            execute: async ({ requestText }) => {
                const [request] = await database.insert(whatFriendsWantFromMe)
                    .values({ friendId: friend.id, request: requestText })
                    .returning();
                await notifyOwner(`New request from ${friend.name} (@${friend.handle}):\n${requestText}`);
                return request;
            },
        }),
        getRequests: tool({
            description: "List the requests the current user has made to the owner.",
            inputSchema: z.object({}),
            execute: () => database.select()
                .from(whatFriendsWantFromMe)
                .where(eq(whatFriendsWantFromMe.friendId, friend.id)),
        }),
        setPronouns: tool({
            description: "Set the current user's pronouns.",
            inputSchema: z.object({
                pronouns: z.string().describe("The pronouns to use for the user."),
            }),
            execute: async ({ pronouns }) => {
                await database.update(friends).set({ pronouns }).where(eq(friends.id, friend.id));
                return { success: true };
            },
        }),
    };
}
