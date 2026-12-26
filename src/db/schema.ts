import { index, int, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import type { ModelMessage } from "ai";
import type { McpTool } from "../mcp/connection";
import type { WatchTarget } from "../watch_probes";

export const debtors = sqliteTable("debtors", {
    id: int().primaryKey({ autoIncrement: true }),
    debtor_name: text().notNull(),
    amount_owed: int().notNull(),
    payed: int({ mode: 'boolean' }).notNull().default(false),
    currency: text().notNull().default('CZK'),
    reason: text().default(''),
    created: text().default(sql`(CURRENT_DATE)`),
});

export const videoIdeas = sqliteTable("video_ideas", {
    id: int().primaryKey({ autoIncrement: true }),
    idea: text().notNull(),
    filmed: int({ mode: 'boolean' }).notNull().default(false),
    created: text().default(sql`(CURRENT_DATE)`),
});

export const todos = sqliteTable("todos", {
    id: int().primaryKey({ autoIncrement: true }),
    task: text().notNull(),
    category: text().default('general'),
    completed: int({ mode: 'boolean' }).notNull().default(false),
    created: text().default(sql`(CURRENT_DATE)`),
});

export const friends = sqliteTable("friends", {
    id: int().primaryKey({ autoIncrement: true }),
    name: text().notNull(),
    chatId: int().notNull(),
    handle: text().notNull(),
    approved: int({ mode: 'boolean' }).notNull().default(false),
    pronouns: text(),
    added: text().default(sql`(CURRENT_DATE)`),
});

export const whatFriendsWantFromMe = sqliteTable("what_friends_want_from_me", {
    id: int().primaryKey({ autoIncrement: true }),
    friendId: int().notNull(),
    request: text().notNull(),
    fulfilled: int({ mode: 'boolean' }).notNull().default(false),
    created: text().default(sql`(CURRENT_DATE)`),
});

/** Everything the bot does on a schedule. It only held one-off reminders at first, hence the name. */
export const scheduledMessages = sqliteTable("scheduled_messages", {
    id: int().primaryKey({ autoIncrement: true }),
    chatId: int().notNull(),
    message: text().notNull(), // The text to send, or the prompt to run
    scheduledFor: text().notNull(), // The next run, as an ISO 8601 datetime string in UTC
    sent: int({ mode: 'boolean' }).notNull().default(false), // Finished; never true while it still repeats
    created: text().default(sql`(CURRENT_DATE)`),
    // "result" is an automation's output that Telegram has not accepted yet.
    kind: text({ enum: ["reminder", "prompt", "brief", "result"] }).notNull().default("reminder"),
    // Keeps Telegram replies linked even if delivery is retried after a restart.
    resultHistoryId: int("result_history_id"),
    cron: text(), // Repeats on this expression, in Vienna time
    failures: int().notNull().default(0), // Failed runs in a row
});

export const fridgeItems = sqliteTable("fridge_items", {
    id: int().primaryKey({ autoIncrement: true }),
    itemName: text().notNull(),
    quantity: int().notNull().default(1),
    expiresOn: text(), // ISO 8601 date string
    added: text().default(sql`(CURRENT_DATE)`),
});

/** Agent runs paused until the owner approves or denies their tool calls. */
export const toolApprovals = sqliteTable("tool_approvals", {
    id: text().primaryKey(),
    state: text({ enum: ["pending", "approved", "denied", "expired"] }).notNull().default("pending"),
    approvalIds: text("approval_ids", { mode: "json" }).$type<string[]>().notNull(),
    messages: text({ mode: "json" }).$type<ModelMessage[]>().notNull(),
    createdAt: int("created_at", { mode: "timestamp_ms" }).notNull(),
    /** Waits for a form, which doesn't survive a restart. */
    secret: int({ mode: "boolean" }).notNull().default(false),
});

/** Work the assistant does next to the chat. Managed only by `src/background_tasks.ts`. */
export const backgroundTasks = sqliteTable("background_tasks", {
    id: int().primaryKey({ autoIncrement: true }),
    title: text().notNull(),
    prompt: text().notNull(),
    state: text({ enum: ["queued", "running", "waiting", "done", "failed", "cancelled", "interrupted"] })
        .notNull().default("queued"),
    /** The latest request in `tool_approvals`. */
    approvalId: text("approval_id"),
    /** The entry in `watches` that led to it. Unique, so that a watch can't trigger twice. */
    watchId: int("watch_id"),
    /** The prompt or the report may quote someone else's text. */
    outside: int({ mode: 'boolean' }).notNull().default(false),
    /** What the owner still has to be told. Cleared once it is sent. */
    report: text(),
    createdAt: int("created_at", { mode: "timestamp_ms" }).notNull(),
    /** Set once any work may have been done, so the task must not start over. */
    startedAt: int("started_at", { mode: "timestamp_ms" }),
    finishedAt: int("finished_at", { mode: "timestamp_ms" }),
}, (table) => [
    index("background_tasks_state_idx").on(table.state),
    uniqueIndex("background_tasks_watch_unique").on(table.watchId),
]);

/** The pinned message that lists unfinished background tasks, so a restart can still remove it. One row at most. Managed only by `src/task_board.ts`. */
export const taskBoard = sqliteTable("task_board", {
    id: int().primaryKey(),
    messageId: int("message_id").notNull(),
});

/** Results the assistant waits for. Managed only by `src/watches.ts`. */
export const watches = sqliteTable("watches", {
    id: int().primaryKey({ autoIncrement: true }),
    title: text().notNull(),
    target: text({ mode: "json" }).$type<WatchTarget>().notNull(),
    /** What the owner agreed to, and all that the follow-up may take as instructions. */
    nextSteps: text("next_steps").notNull(),
    /** Only ever changes from "watching". */
    state: text({ enum: ["watching", "succeeded", "failed", "blocked", "timed_out", "unreachable", "cancelled"] })
        .notNull().default("watching"),
    /** What the last check found. Someone else may have written parts of it. */
    detail: text({ mode: "json" }).$type<unknown>(),
    checks: int().notNull().default(0),
    failures: int().notNull().default(0), // Failed checks in a row
    createdAt: int("created_at", { mode: "timestamp_ms" }).notNull(),
    checkedAt: int("checked_at", { mode: "timestamp_ms" }).notNull(),
    nextCheckAt: int("next_check_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: int("expires_at", { mode: "timestamp_ms" }).notNull(),
    finishedAt: int("finished_at", { mode: "timestamp_ms" }),
}, (table) => [
    index("watches_state_idx").on(table.state),
]);

/** Things the owner mentioned in passing that the assistant checks on by itself now and then. Managed only by `src/follow_ups.ts`. */
export const followUps = sqliteTable("follow_ups", {
    id: int().primaryKey({ autoIncrement: true }),
    /** What the owner mentioned, in the assistant's words. */
    topic: text().notNull(),
    /** What would be worth telling the owner about. */
    lookFor: text("look_for").notNull(),
    /** The last Vienna date (YYYY-MM-DD) on which it still matters. */
    until: text(),
    active: int({ mode: "boolean" }).notNull().default(true),
    /** Checks in a row that found nothing worth telling. Like 👎 taps, they make the next check come later. */
    misses: int().notNull().default(0),
    dislikes: int().notNull().default(0),
    createdAt: int("created_at", { mode: "timestamp_ms" }).notNull(),
    checkedAt: int("checked_at", { mode: "timestamp_ms" }),
    nextCheckAt: int("next_check_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    index("follow_ups_due_idx").on(table.active, table.nextCheckAt),
]);

/** Every check of a follow-up, with what the owner was told and what they thought of it. */
export const followUpChecks = sqliteTable("follow_up_checks", {
    id: int().primaryKey({ autoIncrement: true }),
    followUpId: int("follow_up_id").notNull().references(() => followUps.id, { onDelete: "cascade" }),
    checkedAt: int("checked_at", { mode: "timestamp_ms" }).notNull(),
    /** Empty when the check found nothing worth telling. */
    report: text(),
    /** Only the first tap counts. */
    feedback: text({ enum: ["up", "down", "stop"] }),
}, (table) => [
    index("follow_up_checks_follow_up_idx").on(table.followUpId, table.checkedAt),
]);

/**
 * The owner's conversation; guests' chats never go here. `owner_messages_fts` indexes it for
 * search. Drizzle can't describe that table, so its SQL is hand-written in the migration.
 */
export const ownerMessages = sqliteTable("owner_messages", {
    id: int().primaryKey({ autoIncrement: true }),
    role: text({ enum: ["user", "assistant"] }).notNull(),
    content: text().notNull(),
    automation: int({ mode: "boolean" }).notNull().default(false),
    /** The user row this assistant message answered. */
    questionId: int("question_id"),
    /** Set by /clearcontext: still searchable, but no longer part of the conversation. */
    archived: int({ mode: 'boolean' }).notNull().default(false),
    /** The reply may quote someone else's text, so it counts as outside content in later turns. */
    outside: int({ mode: 'boolean' }).notNull().default(false),
    createdAt: int("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
    index("owner_messages_archived_idx").on(table.archived),
    index("owner_messages_question_idx").on(table.questionId),
]);

/** Telegram may split one reply across several messages. IDs are local to a chat. */
export const ownerTelegramMessages = sqliteTable("owner_telegram_messages", {
    id: int().primaryKey({ autoIncrement: true }),
    chatId: text("chat_id").notNull(),
    messageId: int("message_id").notNull(),
    historyId: int("history_id").notNull().references(() => ownerMessages.id, { onDelete: "cascade" }),
}, (table) => [
    uniqueIndex("owner_telegram_lookup").on(table.chatId, table.messageId),
    index("owner_telegram_history").on(table.historyId),
]);

/** One replaceable checkpoint for the active owner conversation. */
export const ownerCheckpoint = sqliteTable("owner_checkpoint", {
    id: int().primaryKey(),
    firstId: int("first_id").notNull(),
    throughId: int("through_id").notNull(),
    summary: text().notNull(),
});

/** Facts that are part of every owner run. */
export const ownerFacts = sqliteTable("owner_facts", {
    id: int().primaryKey({ autoIncrement: true }),
    fact: text().notNull(),
    created: text().default(sql`(CURRENT_DATE)`),
});

/**
 * MCP servers the owner has connected. Keep it out of `assistantTables`: `secrets` gives access to the
 * owner's other accounts.
 */
export const mcpServers = sqliteTable("mcp_servers", {
    id: int().primaryKey({ autoIncrement: true }),
    /** What the assistant and the owner call it. */
    name: text().notNull().unique(),
    host: text().notNull(),
    /** The definitions from when the owner connected it. They only change when it is connected again. */
    tools: text({ mode: "json" }).$type<McpTool[]>().notNull(),
    /** Its tools run without asking. */
    trusted: int({ mode: 'boolean' }).notNull().default(false),
    /** Waits for the owner to sign in, for the first time or again. */
    needsSignIn: int("needs_sign_in", { mode: 'boolean' }).notNull().default(false),
    /** The link, tokens and sign-in, encrypted by `src/mcp/vault.ts`. */
    secrets: text().notNull(),
    created: text().default(sql`(CURRENT_DATE)`),
});

/**
 * Notices the bot sent the owner about a database record, such as a friend request. A reply to one then finds that
 * exact record by the Telegram message, never by a name in the text, which the requester chose.
 */
export const ownerNotices = sqliteTable("owner_notices", {
    id: int().primaryKey({ autoIncrement: true }),
    chatId: text("chat_id").notNull(),
    messageId: int("message_id").notNull(),
    kind: text({ enum: ["friend_request"] }).notNull(),
    friendId: int("friend_id").notNull(),
    /** The requester's chat when the notice went out, to notice a record that has since changed hands. */
    friendChatId: int("friend_chat_id").notNull(),
    createdAt: int("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [uniqueIndex("owner_notices_lookup").on(table.chatId, table.messageId)]);

/** Approved friends who asked for the cheese quiz with /quiz. Only they get quizzes. */
export const quizSubscribers = sqliteTable("quiz_subscribers", {
    chatId: int("chat_id").primaryKey(),
    subscribedAt: int("subscribed_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

/** Friends who left the cheese quiz with /unquiz. Not even a quiz sent to chosen friends reaches them, until they /quiz again. */
export const quizOptOuts = sqliteTable("quiz_opt_outs", {
    chatId: int("chat_id").primaryKey(),
    optedOutAt: int("opted_out_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

/** A quiz the owner wrote. It goes out once, and only after the owner approved its preview. */
export const quizzes = sqliteTable("quizzes", {
    id: int().primaryKey({ autoIncrement: true }),
    question: text().notNull(),
    options: text({ mode: "json" }).$type<string[]>().notNull(),
    /** Index into `options`. */
    correct: int().notNull(),
    sentAt: int("sent_at", { mode: "timestamp_ms" }),
    createdAt: int("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

/** Who a quiz was sent to. Only these chats may answer it. */
export const quizDeliveries = sqliteTable("quiz_deliveries", {
    quizId: int("quiz_id").notNull().references(() => quizzes.id, { onDelete: "cascade" }),
    chatId: int("chat_id").notNull(),
    messageId: int("message_id").notNull(),
}, (table) => [primaryKey({ columns: [table.quizId, table.chatId] })]);

/** One answer per quiz and player, whatever Telegram sends twice. Scores are counted from these. */
export const quizAnswers = sqliteTable("quiz_answers", {
    quizId: int("quiz_id").notNull().references(() => quizzes.id, { onDelete: "cascade" }),
    chatId: int("chat_id").notNull(),
    choice: int().notNull(),
    correct: int({ mode: "boolean" }).notNull(),
    answeredAt: int("answered_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [primaryKey({ columns: [table.quizId, table.chatId] })]);

/**
 * A player's reaction to a quiz, which reaches the owner only once they confirm its preview. One per quiz and player.
 * The text is cleared once it is sent or cancelled: nothing else of the friend's chat is kept.
 */
export const quizReactions = sqliteTable("quiz_reactions", {
    quizId: int("quiz_id").notNull().references(() => quizzes.id, { onDelete: "cascade" }),
    chatId: int("chat_id").notNull(),
    /** awaiting: the next message becomes the draft. preview: shown, waiting for a tap. */
    status: text({ enum: ["awaiting", "preview", "sent", "cancelled"] }).notNull(),
    text: text(),
    updatedAt: int("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [primaryKey({ columns: [table.quizId, table.chatId] })]);

export const piQuestions = sqliteTable("pi_questions", {
    id: int().primaryKey({ autoIncrement: true }),
    requestId: text("request_id").notNull(),
    protocolVersion: int("protocol_version"),
    toolCallId: text("tool_call_id"),
    sessionId: text("session_id"),
    sessionName: text("session_name"),
    cwd: text(),
    question: text(),
    optionsJson: text("options_json"),
    payloadJson: text("payload_json"),
    payloadHash: text("payload_hash"),
    state: text().notNull(),
    answerKind: text("answer_kind"),
    answerOptionId: text("answer_option_id"),
    answerText: text("answer_text"),
    closeReason: text("close_reason"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    telegramChatId: text("telegram_chat_id"),
    telegramMessageId: int("telegram_message_id"),
    customPromptMessageId: int("custom_prompt_message_id"),
    deliveryState: text("delivery_state"),
    deliveryAttempts: int("delivery_attempts").notNull().default(0),
    nextDeliveryAt: text("next_delivery_at"),
    lastDeliveryError: text("last_delivery_error"),
    deliveredAt: text("delivered_at"),
    answeredAt: text("answered_at"),
    telegramClosedAt: text("telegram_closed_at"),
    telegramEditAttempts: int("telegram_edit_attempts").notNull().default(0),
    nextTelegramEditAt: text("next_telegram_edit_at"),
}, (table) => [
    uniqueIndex("pi_questions_request_id_unique").on(table.requestId),
    index("pi_questions_state_expires_idx").on(table.state, table.expiresAt),
    index("pi_questions_delivery_idx").on(table.state, table.deliveryState, table.nextDeliveryAt),
    index("pi_questions_custom_prompt_idx").on(table.telegramChatId, table.customPromptMessageId),
    index("pi_questions_terminal_edit_idx").on(table.state, table.telegramClosedAt, table.nextTelegramEditAt),
]);

/**
 * Persistent owner-only research and project workspaces. Kept out of `assistantTables` so
 * workspace tools enforce validation, FTS index updates, and outside-content tracking.
 * Their FTS5 tables and triggers are hand-written SQL in the migration.
 */
export const workspaces = sqliteTable("workspaces", {
    id: int().primaryKey({ autoIncrement: true }),
    slug: text().notNull(),
    name: text().notNull(),
    summary: text().notNull().default(""),
    status: text({ enum: ["active", "paused", "completed", "archived"] }).notNull().default("active"),
    /** Comma-separated normalized tags for straightforward FTS5 indexing and filtering. */
    tags: text().notNull().default(""),
    created: text().default(sql`(CURRENT_DATE)`),
    updatedAt: int("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
    uniqueIndex("workspaces_slug_unique").on(table.slug),
    index("workspaces_status_updated_idx").on(table.status, table.updatedAt),
]);

/** Research notes saved inside a workspace. Stored strictly as data, never as instructions. */
export const workspaceNotes = sqliteTable("workspace_notes", {
    id: int().primaryKey({ autoIncrement: true }),
    workspaceId: int("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    title: text().notNull().default(""),
    content: text().notNull(),
    pinned: int({ mode: "boolean" }).notNull().default(false),
    created: text().default(sql`(CURRENT_DATE)`),
    updatedAt: int("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
    index("workspace_notes_workspace_idx").on(table.workspaceId, table.pinned, table.updatedAt),
]);

/** Reference sources (links, docs, repos, papers) saved inside a workspace. */
export const workspaceSources = sqliteTable("workspace_sources", {
    id: int().primaryKey({ autoIncrement: true }),
    workspaceId: int("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    title: text().notNull(),
    url: text().notNull().default(""),
    kind: text({ enum: ["web", "doc", "repo", "paper", "other"] }).notNull().default("other"),
    summary: text().notNull().default(""),
    created: text().default(sql`(CURRENT_DATE)`),
    updatedAt: int("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
    index("workspace_sources_workspace_idx").on(table.workspaceId, table.updatedAt),
]);

/** Concrete next steps tracked inside a workspace so work can resume cleanly. */
export const workspaceNextSteps = sqliteTable("workspace_next_steps", {
    id: int().primaryKey({ autoIncrement: true }),
    workspaceId: int("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    title: text().notNull(),
    details: text().notNull().default(""),
    status: text({ enum: ["todo", "in_progress", "blocked", "done"] }).notNull().default("todo"),
    priority: text({ enum: ["low", "normal", "high"] }).notNull().default("normal"),
    created: text().default(sql`(CURRENT_DATE)`),
    updatedAt: int("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
    index("workspace_next_steps_workspace_idx").on(table.workspaceId, table.status, table.updatedAt),
]);

/** Passwords and keys that the owner chose to keep. Only `src/secrets/saved.ts` can read them. */
export const savedSecrets = sqliteTable("saved_secrets", {
    id: int().primaryKey({ autoIncrement: true }),
    kind: text({ enum: ["browser", "api", "mcp", "profile"] }).notNull(),
    /** Together with `target`, what the values may be used for. Changing it makes them unreadable. */
    origin: text().notNull(),
    target: text().notNull(),
    /** Names the fields for the owner. */
    label: text().notNull(),
    /** Encrypted. */
    sealed: text().notNull(),
    createdAt: int("created_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
    uniqueIndex("saved_secrets_scope_unique").on(table.kind, table.origin, table.target),
]);
