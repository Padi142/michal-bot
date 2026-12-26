import Sandbox, { NotFoundError } from "@e2b/code-interpreter";
import { tool, type InferToolInput } from "ai";
import { eq } from "drizzle-orm";
import { InlineKeyboard } from "gramio";
import { z } from "zod";
import type { ToolCallRequest } from "./approvals";
import { createAutomationTool, nothingToReport } from "./automation_tool";
import { createBackgroundTasks } from "./background_tasks";
import { createPrivateInput } from "./browser/private_input";
import { createSavedProfileStore } from "./browser/profile";
import { createBrowserSessions } from "./browser/sessions";
import { createBrowserTools, type ViewImage } from "./browser/tools";
import { describeScreenshot } from "./media";
import { supportsImages } from "./models";
import { createReusedSandboxes, runCodeWithFallback, type CodeRunResult } from "./code_runner";
import { db } from "./db/client";
import { assistantTableNames, assistantTables, describeTables, getUserFriendRecord } from "./db/utils";
import { createOwnerHistory } from "./history";
import { createE2bSandboxes, loadHomeEgress } from "./mcp/sandbox/sandboxes";
import { createMcpServers } from "./mcp/servers";
import { getRedirectUrl, loadPublicUrl } from "./mcp/sign_in";
import { createOwnerMemory } from "./memory";
import { createFollowUps } from "./follow_ups";
import { createScheduler } from "./scheduler";
import { findUnsafeSetup, loadSecretsKey } from "./secrets/config";
import { createKeyTools } from "./secrets/keys";
import { createSecretRequests, describeFields } from "./secrets/requests";
import { createSavedSecrets } from "./secrets/saved";
import { createTaskBoard } from "./task_board";
import { addButtons, bot, getOwnerChatId, sendImage, sendMarkdownToOwner, sendPhotoToOwner, sendText, sendTextToOwner, taskBoardMessages } from "./telegram";
import { createProbe } from "./watch_probes";
import { createWatches } from "./watches";
import { createFetchUrlTool, createWebSearchTool } from "./web_tools";
import { createOwnerWorkspaces } from "./workspaces";
import { createQuiz } from "./quiz";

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
    code: z.string().describe("The code or shell command to be executed."),
    language: z.enum(["python", "bash", "typescript", "javascript"]).default("bash").describe("The language to run. Without E2B, 'bash', 'typescript', and 'javascript' run locally inside the container."),
    internet: z.boolean().default(false).describe("Whether the code needs internet access when running in E2B."),
});

/** A runCode sandbox stays this long after its last run, then pauses, which keeps its files, packages and variables. */
const CODE_SANDBOX_IDLE_MS = 15 * 60_000;
/** A paused one is deleted after this. */
const CODE_SANDBOX_RETENTION_MS = 24 * 60 * 60_000;

const codeSandboxes = createReusedSandboxes({
    create: (internet) => Sandbox.create({
        allowInternetAccess: internet,
        timeoutMs: CODE_SANDBOX_IDLE_MS,
        lifecycle: { onTimeout: "pause", pausedRetentionMs: CODE_SANDBOX_RETENTION_MS },
        metadata: { purpose: "run-code" },
    }),
    connect: (sandboxId) => Sandbox.connect(sandboxId, { timeoutMs: CODE_SANDBOX_IDLE_MS })
        .catch((error) => error instanceof NotFoundError ? undefined : Promise.reject(error)),
});

async function executeInE2b(
    { code, language, internet }: z.infer<typeof runCodeInput>,
    abortSignal?: AbortSignal,
): Promise<CodeRunResult> {
    const sandbox = await codeSandboxes.acquire(internet);
    try {
        abortSignal?.throwIfAborted();
        const { text, results, logs, error } = await Promise.race([
            sandbox.runCode(code, { language }),
            // E2B can't cancel a run, so give up on it here and let `catch` throw the sandbox away.
            new Promise<never>((_, reject) => {
                abortSignal?.addEventListener("abort", () => reject(abortSignal.reason));
            }),
        ]);
        return error
            ? { runner: "e2b", error: `${error.name}: ${error.value}`, logs }
            : { runner: "e2b", output: text, results, logs };
    } catch (error) {
        await codeSandboxes.discard(internet, sandbox);
        throw error;
    }
}

const runCode = tool({
    description: "Runs code or shell commands. Uses E2B sandbox when E2B_API_KEY is configured and automatically falls back to local container execution (bash, typescript, javascript) otherwise. Both are private, trusted environments: you may use the owner's API keys, tokens and data there. "
        + "In E2B, runs share one sandbox (one with internet, one without) that is kept for a day, so files, installed packages and Python variables from earlier runs are still there; install once, then use. Set a browser-like User-Agent on HTTP requests, since some sites block default clients. For simple HTTP requests, prefer fetchUrl.",
    inputSchema: runCodeInput,
    execute: (input, { abortSignal }) => reportErrors("runCode", async () => {
        await sendTextToOwner(input.code, { code: true });
        const output = await runCodeWithFallback(input, {
            abortSignal,
            runE2b: (args) => executeInE2b(args, abortSignal),
        });
        await sendTextToOwner(JSON.stringify(output, null, 2), { code: true });
        return output;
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

export const ownerHistory = createOwnerHistory({
    database: db,
    configuredTokens: Bun.env.OWNER_CONTEXT_TOKENS,
    chatId: Bun.env.OWNER_CHAT_ID?.trim(),
});

/** Sends the assistant's reply and links it to the history. `keyboard` goes under its last message. */
export async function deliverOwnerReply(text: string, historyId?: number, keyboard?: InlineKeyboard) {
    const ids: number[] = [];
    try {
        await sendMarkdownToOwner(text, (id) => ids.push(id));
    } finally {
        await ownerHistory.linkTelegram(historyId, ids);
    }
    const last = ids.at(-1);
    if (keyboard && last !== undefined) {
        // The text has arrived, which is what matters, so missing buttons are only logged.
        await addButtons(last, keyboard).catch((error) => console.error("Could not add buttons to a reply:", error));
    }
}

/** Reminders and automations. `src/index.ts` starts it, since runs go through the agent that uses these tools. */
export const scheduler = createScheduler({
    database: db,
    sendText: sendTextToOwner,
    sendReply: deliverOwnerReply,
    ownerChatId: () => Number(getOwnerChatId()),
});

const automationTool = createAutomationTool(scheduler);

/** Work next to the chat. `src/index.ts` starts it, for the same reason. */
export const backgroundTasks = createBackgroundTasks({
    database: db,
    deliver: scheduler.deliver,
    onProgress: createTaskBoard({ database: db, messages: taskBoardMessages }).show,
});

/** Things the owner mentioned that the assistant looks into by itself. `src/index.ts` starts it, like the scheduler. */
export const followUps = createFollowUps({
    database: db,
    send: deliverOwnerReply,
    deliverLater: scheduler.deliver,
    notifyOwner: sendTextToOwner,
});

export const ownerMemory = createOwnerMemory({ database: db, notifyOwner: sendTextToOwner });
export const ownerWorkspaces = createOwnerWorkspaces({ database: db, notifyOwner: sendTextToOwner });

/** Where the owner's browser can reach this bot after signing in to an MCP server, if it can at all. */
export const publicUrl = loadPublicUrl(Bun.env);

/** Why the owner can't enter anything privately, if they can't. */
export const privateInputProblem = findUnsafeSetup(Bun.env, { hasPublicUrl: publicUrl !== undefined, uid: process.getuid?.() });
const secretsKey = loadSecretsKey(Bun.env);
/** What the owner chose to keep. Missing without a key to encrypt it with. */
export const savedSecrets = secretsKey && createSavedSecrets({ database: db, key: secretsKey });
/** The forms on which the owner enters what the model must not see. `src/index.ts` serves them. */
export const secretRequests = createSecretRequests({
    botToken: Bun.env.BOT_TOKEN!,
    ownerId: Bun.env.OWNER_USER_ID?.trim() || Bun.env.OWNER_CHAT_ID?.trim() || "",
    saved: savedSecrets,
});

const e2bApiKey = Bun.env.E2B_API_KEY?.trim();

export const mcpServers = createMcpServers({
    savedSecrets,
    // MCP servers without a hosted version run in E2B, and can borrow the owner's home connection.
    sandboxes: e2bApiKey ? createE2bSandboxes({ apiKey: e2bApiKey, home: loadHomeEgress() }) : undefined,
    database: db,
    botToken: Bun.env.BOT_TOKEN!,
    redirectUrl: getRedirectUrl(publicUrl),
    redirectLoads: publicUrl !== undefined,
    redactHistory: ownerHistory.redact,
    sendSignInLink: (text, link) => sendTextToOwner(text, { keyboard: new InlineKeyboard().url("Sign in", link) })
        // Telegram refuses some addresses on buttons, such as very long ones.
        .catch(() => sendTextToOwner(`${text}\n\n${link}`)),
});

/** Results outside the bot that the assistant waits for. Their follow-ups are background tasks. */
export const watches = createWatches({ database: db, probe: createProbe(mcpServers.read), wake: backgroundTasks.addForWatch });

export const browserSessions = createBrowserSessions({
    executablePath: Bun.env.BROWSER_EXECUTABLE || undefined,
    // Without a key, the main browser keeps its sign-ins only until the bot restarts.
    profile: savedSecrets ? createSavedProfileStore(savedSecrets) : undefined,
});
/** Lets the assistant look at a screenshot itself, or have it described if its model can't see. */
const viewImage: ViewImage = async (image) => {
    const data = image.toString("base64");
    return await supportsImages() ? { image: data } : { description: await describeScreenshot(data) };
};
/**
 * Two sets, because each only tells about its own isolated sessions: the chat never picks up a task's, or the other
 * way around. The main browser is the owner's and both use it.
 */
const browserOptions = { sessions: browserSessions, sendScreenshot: sendPhotoToOwner, viewImage, hasPrivateInput: !privateInputProblem };
export const browser = createBrowserTools(browserOptions);
const unattendedBrowser = createBrowserTools(browserOptions);
const privateInput = createPrivateInput({ sessions: browserSessions, requests: secretRequests, unavailable: privateInputProblem });
const keyTools = createKeyTools({
    requests: secretRequests,
    unavailable: privateInputProblem,
    canSave: savedSecrets !== undefined,
    connectMcp: mcpServers.connectWithKey,
});
/** Tools that are approved by sending a form instead of with a button. */
const formApproval = { ...privateInput.approval, ...keyTools.approval };
export const needsForm = ({ toolName }: Pick<ToolCallRequest, "toolName">) => toolName in formApproval;

/** The cheese quiz. Its tool is only in the owner's chat, so no automation or task can send one. */
export const quiz = createQuiz({
    database: db,
    notifyOwner: (text) => sendTextToOwner(text),
    telegram: {
        async sendQuiz(chatId, text, buttons) {
            const keyboard = new InlineKeyboard();
            for (const button of buttons) {
                keyboard.text(button.text, button.data).row();
            }
            return (await bot.api.sendMessage({ chat_id: chatId, text, reply_markup: keyboard })).message_id;
        },
    },
});

/** For runs nobody is watching. They can't start background tasks or watches, so a task can't multiply. */
export const unattendedTools = {
    db_crud,
    getDbSchema,
    runCode,
    sendMessage,
    sendMessageToFriend,
    manageCronJobs: automationTool.manageCronJobs,
    nothingToReport,
    webSearch: createWebSearchTool(),
    fetchUrl: createFetchUrlTool(),
    ...ownerHistory.tools,
    ...ownerMemory.tools,
    ...ownerWorkspaces.tools,
    ...mcpServers.tools,
    ...unattendedBrowser.tools,
    ...privateInput.tools,
    ...keyTools.tools,
};

/** For follow-ups the assistant starts by itself: it can look things up, but not change or send anything. */
export const followUpTools = {
    nothingToReport,
    webSearch: createWebSearchTool(),
    fetchUrl: createFetchUrlTool({ readOnly: true }),
    ...ownerHistory.tools,
    listWorkspaces: ownerWorkspaces.tools.listWorkspaces,
    getWorkspace: ownerWorkspaces.tools.getWorkspace,
    searchWorkspaces: ownerWorkspaces.tools.searchWorkspaces,
};

/** For the owner's chat. Follow-ups only come from what the owner says there. */
export const ownerTools = {
    ...unattendedTools,
    ...browser.tools,
    ...backgroundTasks.tools,
    ...watches.tools,
    ...followUps.tools,
    ...quiz.tools,
};

/**
 * What needs the owner's tap. Only actions that message another person, change who counts as a
 * friend, or could commit the owner to something on a website ask for approval; everything else auto-approves to avoid friction.
 */
export const ownerToolApproval = {
    db_crud: (input: InferToolInput<typeof db_crud>) => {
        // Changing this table decides who counts as a friend.
        if (input.table === "friends" && input.operation !== "read") {
            return "user-approval" as const;
        }
        if (input.table === "scheduledMessages" && input.operation !== "read") {
            return { type: "denied" as const, reason: "Use the manageCronJobs tool to change scheduled messages." };
        }
        return undefined;
    },
    sendMessageToFriend: async ({ chatId }: InferToolInput<typeof sendMessageToFriend>) =>
        await getUserFriendRecord(chatId)
            ? "user-approval" as const
            : { type: "denied" as const, reason: `No friend has the chat ID ${chatId}.` },
    manageCronJobs: automationTool.approval,
    ...quiz.approval,
    ...ownerWorkspaces.approval,
    ...mcpServers.approval,
    ...browser.approval,
    ...formApproval,
};

/** Background tasks also can't schedule more runs of the assistant, which would be another way to multiply. */
export const taskToolApproval = {
    ...ownerToolApproval,
    manageCronJobs: async (input: InferToolInput<typeof automationTool.manageCronJobs>) => {
        // An update can rewrite an automation or resume a paused one. Its `type` is ignored, so look at the row.
        const kind = input.action === "add" ? input.type
            : input.action === "update" && input.id !== undefined ? (await scheduler.find(input.id))?.kind
            : undefined;
        return kind === "prompt"
            ? { type: "denied" as const, reason: "A background task can only add or update reminders. Suggest the automation in your reply instead." }
            : ownerToolApproval.manageCronJobs(input);
    },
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

    if (toolName === "manageQuiz") {
        return quiz.describeCall(input as Parameters<typeof quiz.describeCall>[0]);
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

    if (needsForm(request)) {
        const spec = secretRequests.getSpec(request.toolCallId);
        return spec
            ? `🔒 ${describeFields(spec)}\n${spec.scope.origin}\n\n${spec.action}\n\nMy reason: ${spec.purpose}`
            : "Private input that has already ended. Nothing will happen.";
    }

    return await ownerMemory.describeCall(request)
        ?? await ownerWorkspaces.describeCall(request)
        ?? await mcpServers.describeCall(request)
        ?? browser.describeCall(request)
        ?? `${toolName}: ${JSON.stringify(input, null, 2)}`;
}
