import Sandbox from "@e2b/code-interpreter";
import { webSearch } from "@exalabs/ai-sdk";
import { tool, type InferToolInput, type ModelMessage } from "ai";
import { eq } from "drizzle-orm";
import { InlineKeyboard } from "gramio";
import { z } from "zod";
import type { ToolCallRequest } from "./approvals";
import { createAutomationTool, nothingToReport } from "./automation_tool";
import { db } from "./db/client";
import { assistantTableNames, assistantTables, describeTables, getUserFriendRecord } from "./db/utils";
import { createOwnerHistory } from "./history";
import { createMcpServers } from "./mcp/servers";
import { getRedirectUrl, loadPublicUrl } from "./mcp/sign_in";
import { createOwnerMemory, factToolApproval } from "./memory";
import { askAfterOutsideContent } from "./outside_content";
import { createScheduler } from "./scheduler";
import { getOwnerChatId, sendImage, sendMarkdownToOwner, sendText, sendTextToOwner } from "./telegram";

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
        if (operation === "update") {
            return db.update(table).set(changes).where(eq(table.id, id)).returning();
        }

        const deleted = await db.delete(table).where(eq(table.id, id)).returning();
        if (deleted.length > 0) {
            // Most deletes run without a tap, so leave the owner a copy. A failed notice must not cause a retry.
            await sendTextToOwner(`🗑 Deleted from ${tableName}: ${JSON.stringify(deleted[0])}`)
                .catch((error) => console.error("Could not tell the owner about a delete:", error));
        }
        return deleted;
    }),
});

const getDbSchema = tool({
    description: "Get the database schema",
    inputSchema: z.object({}),
    execute: async () => describeTables(),
});

const runCodeInput = z.object({
    code: z.string().describe("The code to be executed."),
    language: z.enum(["python", "bash", "typescript", "javascript"]).default("python").describe("The programming language of the code. Defaults to python."),
    internet: z.boolean().default(false).describe("Whether the code needs internet access, such as to download something or install a package. Leave it off otherwise, because it can require the owner's approval."),
});

const runCode = tool({
    description: "Runs the code you provide in a sandbox. The user will see the code as well as the results. Use this to complete requests that you otherwise could not do.",
    inputSchema: runCodeInput,
    execute: ({ code, language, internet }, { abortSignal }) => reportErrors("runCode", async () => {
        await sendTextToOwner(code, { code: true });
        const sandbox = await Sandbox.create({ allowInternetAccess: internet });
        try {
            abortSignal?.throwIfAborted();
            const { text, results, logs, error } = await Promise.race([
                sandbox.runCode(code, { language }),
                // E2B can't cancel a run, so give up on it here and let `finally` kill the sandbox.
                new Promise<never>((_, reject) => {
                    abortSignal?.addEventListener("abort", () => reject(abortSignal.reason));
                }),
            ]);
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

/** Reminders and automations. `src/index.ts` starts it, since runs go through the agent that uses these tools. */
export const scheduler = createScheduler({
    database: db,
    sendText: sendTextToOwner,
    sendReply: sendMarkdownToOwner,
    ownerChatId: () => Number(getOwnerChatId()),
});

const automationTool = createAutomationTool(scheduler);
export const ownerHistory = createOwnerHistory({ database: db, configuredSize: Bun.env.OWNER_CONTEXT_SIZE });
export const ownerMemory = createOwnerMemory({ database: db, notifyOwner: sendTextToOwner });

/** Where the owner's browser can reach this bot after signing in to an MCP server, if it can at all. */
export const publicUrl = loadPublicUrl(Bun.env);

export const mcpServers = createMcpServers({
    database: db,
    botToken: Bun.env.BOT_TOKEN!,
    redirectUrl: getRedirectUrl(publicUrl),
    redirectLoads: publicUrl !== undefined,
    redactHistory: ownerHistory.redact,
    sendSignInLink: (text, link) => sendTextToOwner(text, { keyboard: new InlineKeyboard().url("Sign in", link) })
        // Telegram refuses some addresses on buttons, such as very long ones.
        .catch(() => sendTextToOwner(`${text}\n\n${link}`)),
});

export const ownerTools = {
    db_crud,
    getDbSchema,
    runCode,
    sendMessage,
    sendMessageToFriend,
    manageCronJobs: automationTool.manageCronJobs,
    nothingToReport,
    webSearch: webSearch(),
    ...ownerHistory.tools,
    ...ownerMemory.tools,
    ...mcpServers.tools,
};

/**
 * What needs the owner's tap. Reaching other people always does. Everything else follows the
 * auto-approve rule in `askAfterOutsideContent`, so the owner is rarely asked about their own requests.
 */
export const ownerToolApproval = {
    db_crud: (input: InferToolInput<typeof db_crud>, run: { messages: ModelMessage[] }) => {
        // Changing this table decides who counts as a friend.
        if (input.table === "friends" && input.operation !== "read") {
            return "user-approval" as const;
        }
        if (input.table === "scheduledMessages" && input.operation !== "read") {
            return { type: "denied" as const, reason: "Use the manageCronJobs tool to change scheduled messages." };
        }
        // A fridge photo counts as outside text, but clearing out what's gone is the point of sending one.
        return input.operation === "delete" && input.table !== "fridgeItems"
            ? askAfterOutsideContent(input, run)
            : undefined;
    },
    // Code without internet can't leak anything or reach anyone, whoever is behind it.
    runCode: (input: InferToolInput<typeof runCode>, run: { messages: ModelMessage[] }) =>
        input.internet ? askAfterOutsideContent(input, run) : undefined,
    // Telegram downloads the image, so its address could carry private data out.
    sendMessage: (input: InferToolInput<typeof sendMessage>, run: { messages: ModelMessage[] }) =>
        input.imageUrl ? askAfterOutsideContent(input, run) : undefined,
    sendMessageToFriend: async ({ chatId }: InferToolInput<typeof sendMessageToFriend>) =>
        await getUserFriendRecord(chatId)
            ? "user-approval" as const
            : { type: "denied" as const, reason: `No friend has the chat ID ${chatId}.` },
    manageCronJobs: automationTool.approval,
    ...factToolApproval,
    ...mcpServers.approval,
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

    if (toolName === "sendMessage") {
        const { message, imageUrl, caption } = messageInput.parse(input);
        return [
            `Load an image from the internet, after reading text from someone else:\n${imageUrl}`,
            caption || message,
        ].filter(Boolean).join("\n");
    }

    if (toolName === "runCode") {
        return `Run code with internet access, after reading text from someone else:\n${runCodeInput.parse(input).code}`;
    }

    if (toolName === "manageCronJobs") {
        return automationTool.describe(input);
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

    return await ownerMemory.describeCall(request)
        ?? await mcpServers.describeCall(request)
        ?? `${toolName}: ${JSON.stringify(input, null, 2)}`;
}
