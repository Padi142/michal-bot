import Sandbox from "@e2b/code-interpreter";
import { webSearch } from "@exalabs/ai-sdk";
import { tool, type InferToolInput } from "ai";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { ToolCallRequest } from "./approvals";
import { db } from "./db/client";
import { assistantTableNames, assistantTables, describeTables, getUserFriendRecord } from "./db/utils";
import { createOwnerHistory } from "./history";
import { createOwnerMemory, factToolApproval } from "./memory";
import { cancelScheduledMessage, getPendingScheduledMessages, scheduleMessage } from "./scheduler";
import { getOwnerChatId, sendImage, sendText, sendTextToOwner } from "./telegram";
import { formatViennaTime, parseRelativeTime, parseViennaTime } from "./time_utils";

/** Returns errors to the model so it can explain or correct them. */
async function reportErrors<T>(toolName: string, run: () => Promise<T>): Promise<T | { error: string }> {
    try {
        return await run();
    } catch (error) {
        console.error(`Error in ${toolName} tool:`, error);
        return { error: error instanceof Error ? error.message : String(error) };
    }
}

const dbCrudInput = z.object({
    operation: z.enum(["create", "read", "update", "delete"]).describe("The operation to perform. Read returns all records."),
    table: z.enum(assistantTableNames).describe("The table to perform the operation on. scheduledMessages is read-only here; use manageCronJobs to change it."),
    data: z.record(z.string(), z.any()).optional().describe("Required for everything except read. Must follow the table schema. Update and delete need the record's 'id'."),
});

const db_crud = tool({
    description: "Allows basic CRUD operations on the database. Check the schema for table structures before using this tool.",
    inputSchema: dbCrudInput,
    execute: ({ operation, table: tableName, data }) => reportErrors("db_crud", async () => {
        const table = assistantTables[tableName];
        if (operation === "read") {
            return db.select().from(table);
        }
        // Reminders also have an in-memory job, which a direct write would leave out of sync.
        if (tableName === "scheduledMessages") {
            throw new Error("Use the manageCronJobs tool to change scheduled messages.");
        }
        if (!data) {
            throw new Error(`Data is required for the ${operation} operation.`);
        }
        if (operation === "create") {
            return db.insert(table).values(data).returning();
        }

        const { id, ...changes } = data;
        if (!id) {
            throw new Error(`Data with 'id' is required for the ${operation} operation.`);
        }
        return operation === "update"
            ? db.update(table).set(changes).where(eq(table.id, id)).returning()
            : db.delete(table).where(eq(table.id, id)).returning();
    }),
});

const getDbSchema = tool({
    description: "Get the database schema",
    inputSchema: z.object({}),
    execute: async () => describeTables(),
});

const runCode = tool({
    description: "Runs the code you provide. The user will see the code as well as the results. Use this to complete requests that you otherwise could not do.",
    inputSchema: z.object({
        code: z.string().describe("The code to be executed."),
        language: z.enum(["python", "bash", "typescript", "javascript"]).default("python").describe("The programming language of the code. Defaults to python."),
    }),
    execute: ({ code, language }) => reportErrors("runCode", async () => {
        await sendTextToOwner(code, { code: true });
        const sandbox = await Sandbox.create();
        try {
            const { text, results, logs, error } = await sandbox.runCode(code, { language });
            const output = error
                ? { error: `${error.name}: ${error.value}`, logs }
                : { output: text, results, logs };
            await sendTextToOwner(JSON.stringify(output, null, 2), { code: true });
            return output;
        } finally {
            await sandbox.kill();
        }
    }),
});

const messageInput = z.object({
    message: z.string().optional().describe("The message text to send"),
    imageUrl: z.string().optional().describe("Optional URL of an image to send"),
    caption: z.string().optional().describe("Optional caption for the image (used when sending an image)"),
});

async function sendTextOrImage(chatId: number | string, { message, imageUrl, caption }: z.infer<typeof messageInput>) {
    if (imageUrl) {
        return sendImage(chatId, imageUrl, caption || message);
    }
    if (message) {
        return sendText(chatId, message);
    }
    throw new Error("Either message or imageUrl must be provided.");
}

const sendMessage = tool({
    description: "Send a message, an image, or both to the owner via Telegram. Use when necessary to notify the owner.",
    inputSchema: messageInput,
    execute: (input) => reportErrors("sendMessage", () => sendTextOrImage(getOwnerChatId(), input)),
});

const friendMessageInput = messageInput.extend({
    chatId: z.number().describe("The chat ID of the friend to send the message to"),
});

const sendMessageToFriend = tool({
    description: "Send a message, an image, or both to a friend via Telegram. Use when explicitly told to do so. Message must be in Czech. Always get the chatId from the friends table before using this tool.",
    inputSchema: friendMessageInput,
    execute: ({ chatId, ...input }) => reportErrors("sendMessageToFriend", () => sendTextOrImage(chatId, input)),
});

const manageCronJobs = tool({
    description: "Add, remove, or list the owner's reminders. Times are in Vienna local time. Use ISO datetime strings (e.g., '2026-01-17T09:00:00') or relative time (e.g., 'in 2 hours').",
    inputSchema: z.object({
        action: z.enum(["add", "remove", "list"]).describe("The action to perform."),
        message: z.string().optional().describe("The reminder text. Required for 'add'."),
        scheduledTime: z.string().optional().describe("When to send the reminder. Required for 'add'."),
        id: z.number().optional().describe("The ID of the reminder to cancel. Required for 'remove'."),
    }),
    execute: ({ action, message, scheduledTime, id }) => reportErrors("manageCronJobs", async () => {
        switch (action) {
            case "add": {
                if (!message || !scheduledTime) {
                    throw new Error("Both 'message' and 'scheduledTime' are required for 'add'.");
                }
                const fireAt = parseRelativeTime(scheduledTime) ?? parseViennaTime(scheduledTime);
                if (!fireAt) {
                    throw new Error(`Invalid time: ${scheduledTime}. Use an ISO datetime or relative time such as 'in 2 hours'.`);
                }
                if (fireAt <= new Date()) {
                    throw new Error(`${formatViennaTime(fireAt)} is in the past.`);
                }
                const reminder = await scheduleMessage(message, fireAt);
                return { id: reminder.id, scheduledFor: formatViennaTime(fireAt) };
            }
            case "remove": {
                if (!id) {
                    throw new Error("'id' is required for 'remove'.");
                }
                return { removed: await cancelScheduledMessage(id) };
            }
            case "list": {
                const reminders = await getPendingScheduledMessages();
                return reminders.map(({ id, message, scheduledFor }) => ({
                    id,
                    message,
                    scheduledFor: formatViennaTime(new Date(scheduledFor)),
                }));
            }
        }
    }),
});

export const ownerHistory = createOwnerHistory({ database: db, configuredSize: Bun.env.OWNER_CONTEXT_SIZE });
export const ownerMemory = createOwnerMemory({ database: db, notifyOwner: sendTextToOwner });

export const ownerTools = {
    db_crud,
    getDbSchema,
    runCode,
    sendMessage,
    sendMessageToFriend,
    manageCronJobs,
    webSearch: webSearch(),
    ...ownerHistory.tools,
    ...ownerMemory.tools,
};

/**
 * Actions that need the owner's tap before they run. The model also reads friends' requests
 * and web pages, so it can't be trusted to ask for confirmation on its own.
 */
export const ownerToolApproval = {
    db_crud: ({ operation, table }: InferToolInput<typeof db_crud>) =>
        operation === "delete" || (table === "friends" && operation !== "read")
            ? "user-approval" as const
            : undefined,
    sendMessageToFriend: async ({ chatId }: InferToolInput<typeof sendMessageToFriend>) =>
        await getUserFriendRecord(chatId)
            ? "user-approval" as const
            : { type: "denied" as const, reason: `No friend has the chat ID ${chatId}.` },
    ...factToolApproval,
};

/** Describes a tool call from real data, not from the model's own account of it. */
export async function describeToolCall(request: ToolCallRequest): Promise<string> {
    const { toolName, input } = request;
    if (toolName === "sendMessageToFriend") {
        const { chatId, message, imageUrl, caption } = friendMessageInput.parse(input);
        const friend = await getUserFriendRecord(chatId);
        return [
            `Send to ${friend?.name ?? "unknown"} (@${friend?.handle ?? "unknown"}):`,
            imageUrl && `Image: ${imageUrl}`,
            imageUrl ? caption || message : message,
        ].filter(Boolean).join("\n");
    }

    if (toolName === "db_crud") {
        const { operation, table: tableName, data = {} } = dbCrudInput.parse(input);
        const { id, ...changes } = data;
        const table = assistantTables[tableName];
        const [current] = id ? await db.select().from(table).where(eq(table.id, id)) : [];
        return [
            `${operation[0]!.toUpperCase()}${operation.slice(1)} in ${tableName}:`,
            id && (current ? JSON.stringify(current, null, 2) : `No record has the ID ${id}.`),
            operation !== "delete" && `New values: ${JSON.stringify(changes, null, 2)}`,
        ].filter(Boolean).join("\n");
    }

    return await ownerMemory.describeCall(request) ?? `${toolName}: ${JSON.stringify(input, null, 2)}`;
}
