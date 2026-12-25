import { tool } from "ai";
import { and, count, desc, eq, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "./db/client";
import { ownerMessages } from "./db/schema";
import { OUTSIDE_REPLY } from "./outside_content";
import { formatViennaTime } from "./time_utils";

const DEFAULT_CONTEXT_SIZE = 12;
const MIN_CONTEXT_SIZE = 1;
const MAX_CONTEXT_SIZE = 100;
const MAX_SEARCH_RESULTS = 10;

/**
 * Turns free text into an FTS5 query that matches any word starting with one of the given words.
 * Only letters and digits get through, and quoted, so the text can't contain FTS5 syntax.
 */
function toFtsQuery(text: string): string {
    const words = text.normalize("NFC").match(/[\p{L}\p{N}]+/gu) ?? [];
    return words.map((word) => `"${word}"*`).join(" OR ");
}

/** The owner's conversation: the recent part goes to the model, and all of it can be searched. */
export function createOwnerHistory(
    { database, configuredSize }: { database: Database; configuredSize?: string },
) {
    let contextSize = Math.min(MAX_CONTEXT_SIZE, Math.max(
        MIN_CONTEXT_SIZE,
        Number.parseInt(configuredSize ?? "", 10) || DEFAULT_CONTEXT_SIZE,
    ));

    const inConversation = eq(ownerMessages.archived, false);
    const redacted = new Map<string, string>();

    async function add(role: "user" | "assistant", content: string, { outside = false } = {}) {
        // The assistant could repeat a key it was just given. The owner may send one again, and then it is needed.
        const text = role === "user" ? content : [...redacted].reduce(
            (rest, [secret, replacement]) => rest.replaceAll(secret, replacement), content);
        if (text.trim()) {
            await database.insert(ownerMessages).values({ role, content: text.trim(), outside });
        }
    }

    /** Replaces a secret in everything that was said so far and in what the assistant says from now on. */
    async function redact(secret: string, replacement: string) {
        redacted.set(secret, replacement);
        await database.update(ownerMessages)
            .set({ content: sql`replace(${ownerMessages.content}, ${secret}, ${replacement})` })
            .where(sql`instr(${ownerMessages.content}, ${secret}) > 0`);
    }

    /**
     * The most recent messages of the current conversation, oldest first. The owner's messages carry the
     * time they were sent, which never changes, unlike a clock in the instructions.
     */
    async function loadContext() {
        const messages = await database
            .select({ role: ownerMessages.role, content: ownerMessages.content, outside: ownerMessages.outside, createdAt: ownerMessages.createdAt })
            .from(ownerMessages)
            .where(inConversation)
            .orderBy(desc(ownerMessages.id))
            .limit(contextSize);
        return messages.reverse().map(({ outside, createdAt, role, content }) => ({
            role,
            content: role === "user" ? `[${formatViennaTime(createdAt)}] ${content}` : content,
            ...(outside ? { providerOptions: OUTSIDE_REPLY } : {}),
        }));
    }

    async function getStats() {
        const [stored] = await database.select({ messages: count() }).from(ownerMessages).where(inConversation);
        return { contextSize, storedMessages: stored?.messages ?? 0 };
    }

    /** Returns an error message if the size is out of range. */
    function setContextSize(size: number): string | undefined {
        if (!Number.isInteger(size) || size < MIN_CONTEXT_SIZE || size > MAX_CONTEXT_SIZE) {
            return `Context size must be a whole number between ${MIN_CONTEXT_SIZE} and ${MAX_CONTEXT_SIZE}.`;
        }
        contextSize = size;
    }

    /** Starts a fresh conversation and returns how many messages were set aside. They stay searchable. */
    async function clearContext(): Promise<number> {
        const { rowsAffected } = await database.update(ownerMessages).set({ archived: true }).where(inConversation);
        return rowsAffected;
    }

    async function search(text: string) {
        const query = toFtsQuery(text);
        if (!query) {
            return [];
        }
        // The model already sees these, and the question itself would always be the best match.
        const visible = database.select({ id: ownerMessages.id })
            .from(ownerMessages)
            .where(inConversation)
            .orderBy(desc(ownerMessages.id))
            .limit(contextSize);
        const matches = await database
            .select({
                role: ownerMessages.role,
                sentAt: ownerMessages.createdAt,
                excerpt: sql<string>`snippet(owner_messages_fts, 0, '', '', '…', 64)`,
            })
            .from(ownerMessages)
            .innerJoin(sql`owner_messages_fts`, sql`owner_messages_fts.rowid = ${ownerMessages.id}`)
            .where(and(sql`owner_messages_fts MATCH ${query}`, notInArray(ownerMessages.id, visible)))
            .orderBy(sql`owner_messages_fts.rank`)
            .limit(MAX_SEARCH_RESULTS);
        return matches.map(({ sentAt, ...match }) => ({ ...match, sentAt: formatViennaTime(sentAt) }));
    }

    const searchHistory = tool({
        description: "Search older messages between you and the owner that you can no longer see, including ones from before the context was cleared. Use it when the owner refers to something you don't remember. Best matches come first.",
        inputSchema: z.object({
            query: z.string().describe("A few keywords in the language the owner used. Matches words that start with any of them, so prefer word stems. Accents don't matter."),
        }),
        execute: ({ query }) => search(query),
    });

    return { add, redact, loadContext, getStats, setContextSize, clearContext, search, tools: { searchHistory } };
}
