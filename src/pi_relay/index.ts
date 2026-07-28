import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import * as schema from "../db/schema";
import { piQuestions } from "../db/schema";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_TELEGRAM_MESSAGE_LENGTH = 4_096;
const MAX_TELEGRAM_BUTTON_LENGTH = 64;
const MAX_CALLBACK_DATA_BYTES = 64;

type Database = LibSQLDatabase<typeof schema>;
type QuestionRecord = typeof piQuestions.$inferSelect;

type QuestionState = "pending" | "answered" | "cancelled" | "expired";
type DeliveryState = "queued" | "sending" | "delivered" | "failed";
type CloseReason = "answered_local" | "dismissed" | "cancelled" | "shutdown";

export interface PiQuestionOption {
    id: string;
    label: string;
    description?: string;
    isOther?: boolean;
}

export interface PiRemoteQuestion {
    version: 1;
    requestId: string;
    toolCallId: string;
    sessionId: string;
    sessionName?: string;
    createdAt: string;
    cwd: string;
    question: string;
    options: PiQuestionOption[];
}

export interface TelegramQuestion {
    chatId: string;
    requestId: string;
    text: string;
    buttons: Array<{
        optionId: string;
        text: string;
        callbackData: string;
    }>;
}

export interface PiRelayTelegram {
    sendQuestion(question: TelegramQuestion): Promise<{ messageId: number }>;
    sendCustomPrompt(input: {
        chatId: string;
        requestId: string;
        replyToMessageId: number;
    }): Promise<{ messageId: number }>;
    sendNotice(input: {
        chatId: string;
        text: string;
        replyToMessageId?: number;
    }): Promise<void>;
    editQuestion(input: {
        chatId: string;
        messageId: number;
        text: string;
    }): Promise<void>;
    answerCallback(input: {
        callbackId: string;
        text?: string;
        showAlert?: boolean;
    }): Promise<void>;
}

export interface PiRelayConfig {
    token: string;
    ownerChatId: string;
    ownerUserId: string;
    hostname: string;
    port: number;
    expiryHours: number;
    retentionHours: number;
}

export interface PiRelayCallback {
    callbackId: string;
    data: string;
    chatId?: string;
    userId: string;
    messageId?: number;
}

export interface PiRelayMessage {
    chatId: string;
    userId: string;
    messageId: number;
    replyToMessageId?: number;
    text?: string;
    forwarded: boolean;
}

export interface PiQuestionRelay {
    start(): Promise<{ url: string }>;
    stop(): Promise<void>;
    handleCallback(callback: PiRelayCallback): Promise<void>;
    handleMessage(message: PiRelayMessage): Promise<boolean>;
}

interface CreatePiQuestionRelayOptions {
    database: Database;
    telegram: PiRelayTelegram;
    config: PiRelayConfig;
    now?: () => Date;
    workerIntervalMs?: number;
}

class HttpError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(
    record: Record<string, unknown>,
    key: string,
    maximumLength = 100_000,
): string {
    const value = record[key];
    if (typeof value !== "string" || value.length === 0 || value.length > maximumLength) {
        throw new HttpError(400, `${key} must be a non-empty string`);
    }
    return value;
}

function optionalString(
    record: Record<string, unknown>,
    key: string,
    maximumLength = 100_000,
): string | undefined {
    const value = record[key];
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== "string" || value.length > maximumLength) {
        throw new HttpError(400, `${key} must be a string`);
    }
    return value;
}

function validateQuestion(value: unknown): PiRemoteQuestion {
    if (!isRecord(value)) {
        throw new HttpError(400, "request body must be a JSON object");
    }
    if (value.version !== 1) {
        throw new HttpError(400, "unsupported protocol version");
    }

    const rawOptions = value.options;
    if (!Array.isArray(rawOptions) || rawOptions.length < 3 || rawOptions.length > 6) {
        throw new HttpError(400, "options must contain two to five choices and a custom choice");
    }

    const options = rawOptions.map((rawOption, index): PiQuestionOption => {
        if (!isRecord(rawOption)) {
            throw new HttpError(400, `options[${index}] must be an object`);
        }

        const id = requiredString(rawOption, "id", 16);
        const label = requiredString(rawOption, "label", 10_000);
        const description = optionalString(rawOption, "description", 20_000);
        const isOther = rawOption.isOther;
        if (isOther !== undefined && typeof isOther !== "boolean") {
            throw new HttpError(400, `options[${index}].isOther must be a boolean`);
        }

        return {
            id,
            label,
            ...(description === undefined ? {} : { description }),
            ...(isOther === true ? { isOther: true } : {}),
        };
    });

    const normalOptions = options.slice(0, -1);
    const customOption = options.at(-1)!;
    if (
        customOption.id !== "other"
        || customOption.isOther !== true
        || normalOptions.some((option, index) => (
            option.id !== String(index + 1)
            || option.isOther === true
        ))
    ) {
        throw new HttpError(400, "options must end with the custom 'other' choice");
    }

    const sessionName = optionalString(value, "sessionName", 10_000);
    const question: PiRemoteQuestion = {
        version: 1,
        requestId: requiredString(value, "requestId", 1_024),
        toolCallId: requiredString(value, "toolCallId", 10_000),
        sessionId: requiredString(value, "sessionId", 10_000),
        createdAt: requiredString(value, "createdAt", 128),
        cwd: requiredString(value, "cwd", 20_000),
        question: requiredString(value, "question", 100_000),
        options,
    };

    if (!Number.isFinite(Date.parse(question.createdAt))) {
        throw new HttpError(400, "createdAt must be an ISO date");
    }
    if (sessionName !== undefined) {
        question.sessionName = sessionName;
    }

    return question;
}

async function readJsonBody(request: Request): Promise<unknown> {
    const contentLength = request.headers.get("content-length");
    if (contentLength !== null && Number(contentLength) > MAX_BODY_BYTES) {
        throw new HttpError(413, "request body is too large");
    }
    if (!request.body) {
        throw new HttpError(400, "request body is required");
    }

    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    while (true) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        totalBytes += value.byteLength;
        if (totalBytes > MAX_BODY_BYTES) {
            await reader.cancel();
            throw new HttpError(413, "request body is too large");
        }
        chunks.push(value);
    }

    const body = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
    }

    try {
        return JSON.parse(new TextDecoder().decode(body));
    } catch {
        throw new HttpError(400, "request body must be valid JSON");
    }
}

function digest(value: string): Buffer {
    return createHash("sha256").update(value).digest();
}

function authorized(request: Request, token: string): boolean {
    const authorization = request.headers.get("authorization");
    if (!authorization?.startsWith("Bearer ")) {
        return false;
    }

    return timingSafeEqual(digest(authorization.slice(7)), digest(token));
}

function jsonResponse(value: unknown, status = 200): Response {
    return Response.json(value, { status });
}

function sanitizeTelegramText(value: string): string {
    return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

function truncate(value: string, maximumLength: number): string {
    if (value.length <= maximumLength) {
        return value;
    }
    let truncated = value.slice(0, Math.max(0, maximumLength - 1));
    const finalCodeUnit = truncated.charCodeAt(truncated.length - 1);
    if (finalCodeUnit >= 0xD800 && finalCodeUnit <= 0xDBFF) {
        truncated = truncated.slice(0, -1);
    }
    return `${truncated}…`;
}

function formatQuestion(question: PiRemoteQuestion): string {
    const sections = [
        "Pi needs your input",
        sanitizeTelegramText(question.question),
        question.options
            .filter((option) => option.isOther !== true)
            .map((option) => {
                const description = option.description
                    ? `\n   ${sanitizeTelegramText(option.description)}`
                    : "";
                return `${option.id}. ${sanitizeTelegramText(option.label)}${description}`;
            })
            .join("\n\n"),
        [
            question.sessionName
                ? `Session: ${sanitizeTelegramText(question.sessionName)}`
                : undefined,
            `Project: ${sanitizeTelegramText(question.cwd)}`,
        ].filter(Boolean).join("\n"),
    ];

    return truncate(sections.filter(Boolean).join("\n\n"), MAX_TELEGRAM_MESSAGE_LENGTH);
}

function createTelegramQuestion(record: QuestionRecord): TelegramQuestion {
    if (!record.payloadJson || !record.optionsJson) {
        throw new Error(`Question ${record.requestId} has no deliverable payload`);
    }

    const question = JSON.parse(record.payloadJson) as PiRemoteQuestion;
    const options = JSON.parse(record.optionsJson) as PiQuestionOption[];
    const buttons = options.map((option) => {
        const callbackData = `piq:${record.id}:${option.id}`;
        if (new TextEncoder().encode(callbackData).byteLength > MAX_CALLBACK_DATA_BYTES) {
            throw new Error(`Question ${record.requestId} produced oversized callback data`);
        }

        return {
            optionId: option.id,
            text: truncate(
                option.isOther === true
                    ? "✎ Write my own answer"
                    : `${option.id}. ${sanitizeTelegramText(option.label)}`,
                MAX_TELEGRAM_BUTTON_LENGTH,
            ),
            callbackData,
        };
    });

    return {
        chatId: record.telegramChatId!,
        requestId: record.requestId,
        text: formatQuestion(question),
        buttons,
    };
}

function deliveryRetryDelay(attempts: number): number {
    return Math.min(60_000, 1_000 * (2 ** Math.max(0, attempts - 1)));
}

function terminalStatusText(record: QuestionRecord): string {
    if (record.state === "cancelled") {
        return "Closed locally.";
    }
    if (record.state === "expired") {
        return "Question expired.";
    }
    if (record.answerKind === "custom") {
        return "Custom answer received.";
    }
    if (record.answerKind === "option" && record.optionsJson && record.answerOptionId) {
        const options = JSON.parse(record.optionsJson) as PiQuestionOption[];
        const selected = options.find((option) => option.id === record.answerOptionId);
        if (selected) {
            return `Selected: ${selected.id}. ${sanitizeTelegramText(selected.label)}`;
        }
    }
    return "Answer received.";
}

function terminalResponse(record: QuestionRecord): Response {
    if (record.state === "cancelled") {
        return jsonResponse({ status: "cancelled" });
    }
    if (record.state === "expired") {
        return jsonResponse({ status: "expired" });
    }
    if (record.state === "answered" && record.answerKind === "option") {
        return jsonResponse({
            status: "answered",
            answer: {
                kind: "option",
                optionId: record.answerOptionId,
            },
        });
    }
    if (record.state === "answered" && record.answerKind === "custom") {
        return jsonResponse({
            status: "answered",
            answer: {
                kind: "custom",
                text: record.answerText,
            },
        });
    }
    throw new Error(`Question ${record.requestId} has an invalid terminal state`);
}

function decodeRequestId(encodedRequestId: string): string {
    try {
        const requestId = decodeURIComponent(encodedRequestId);
        if (!requestId) {
            throw new Error("empty request id");
        }
        return requestId;
    } catch {
        throw new HttpError(400, "requestId is not valid URL encoding");
    }
}

class DefaultPiQuestionRelay implements PiQuestionRelay {
    private readonly database: Database;
    private readonly telegram: PiRelayTelegram;
    private readonly config: PiRelayConfig;
    private readonly now: () => Date;
    private readonly workerIntervalMs: number;
    private server?: Bun.Server<undefined>;
    private workerTimer?: ReturnType<typeof setInterval>;
    private processingDeliveries = false;
    private processingMaintenance = false;
    private readonly waiters = new Map<string, Set<() => void>>();

    constructor(options: CreatePiQuestionRelayOptions) {
        this.database = options.database;
        this.telegram = options.telegram;
        this.config = options.config;
        this.now = options.now ?? (() => new Date());
        this.workerIntervalMs = options.workerIntervalMs ?? 30_000;
    }

    async start(): Promise<{ url: string }> {
        if (this.server) {
            return { url: this.server.url.toString().replace(/\/$/, "") };
        }

        const now = this.now().toISOString();
        await this.database.update(piQuestions)
            .set({
                deliveryState: "queued" satisfies DeliveryState,
                nextDeliveryAt: now,
                updatedAt: now,
            })
            .where(and(
                eq(piQuestions.state, "pending" satisfies QuestionState),
                eq(piQuestions.deliveryState, "sending" satisfies DeliveryState),
            ));
        await this.database.update(piQuestions)
            .set({
                customPromptMessageId: null,
                updatedAt: now,
            })
            .where(and(
                eq(piQuestions.state, "pending" satisfies QuestionState),
                eq(piQuestions.customPromptMessageId, -1),
            ));

        this.server = Bun.serve({
            hostname: this.config.hostname,
            port: this.config.port,
            fetch: (request) => this.handleRequest(request),
        });
        this.workerTimer = setInterval(() => {
            void this.runMaintenance();
        }, this.workerIntervalMs);
        void this.runMaintenance();

        return { url: this.server.url.toString().replace(/\/$/, "") };
    }

    async stop(): Promise<void> {
        if (this.workerTimer) {
            clearInterval(this.workerTimer);
            this.workerTimer = undefined;
        }
        if (this.server) {
            await this.server.stop(true);
            this.server = undefined;
        }
    }

    private async handleRequest(request: Request): Promise<Response> {
        try {
            const url = new URL(request.url);
            if (request.method === "GET" && url.pathname === "/healthz") {
                return jsonResponse({ status: "ok" });
            }
            if (!authorized(request, this.config.token)) {
                console.warn("Pi relay authentication rejected", {
                    method: request.method,
                    path: url.pathname,
                });
                return jsonResponse({ error: "unauthorized" }, 401);
            }
            if (request.method === "POST" && url.pathname === "/v1/pi/questions") {
                return await this.acceptQuestion(request);
            }
            const answerMatch = url.pathname.match(/^\/v1\/pi\/questions\/(.+)\/answer$/);
            if (request.method === "GET" && answerMatch?.[1]) {
                return await this.waitForAnswer(
                    request,
                    decodeRequestId(answerMatch[1]),
                    url.searchParams.get("wait"),
                );
            }
            const questionMatch = url.pathname.match(/^\/v1\/pi\/questions\/([^/]+)$/);
            if (request.method === "DELETE" && questionMatch?.[1]) {
                return await this.cancelQuestion(
                    request,
                    decodeRequestId(questionMatch[1]),
                );
            }

            return jsonResponse({ error: "not found" }, 404);
        } catch (error) {
            if (error instanceof HttpError) {
                console.warn("Pi relay request rejected", {
                    method: request.method,
                    path: new URL(request.url).pathname,
                    status: error.status,
                    error: error.message,
                });
                return jsonResponse({ error: error.message }, error.status);
            }
            console.error("Pi relay HTTP request failed:", error);
            return jsonResponse({ error: "internal server error" }, 500);
        }
    }

    async handleCallback(callback: PiRelayCallback): Promise<void> {
        const match = callback.data.match(/^piq:(\d+):([^:]+)$/);
        if (!match?.[1] || !match[2]) {
            await this.acknowledgeCallback(callback.callbackId, "This question is no longer available.");
            return;
        }
        if (
            callback.chatId !== this.config.ownerChatId
            || callback.userId !== this.config.ownerUserId
        ) {
            await this.acknowledgeCallback(callback.callbackId, "Not authorized.", true);
            return;
        }

        const record = await this.findById(Number(match[1]));
        if (
            !record
            || record.telegramChatId !== callback.chatId
            || record.telegramMessageId !== callback.messageId
        ) {
            await this.acknowledgeCallback(callback.callbackId, "This question is no longer available.");
            return;
        }
        if (record.state !== "pending") {
            await this.acknowledgeCallback(
                callback.callbackId,
                record.state === "answered"
                    ? "Already answered."
                    : record.state === "cancelled"
                        ? "Closed locally."
                        : "Question expired.",
            );
            return;
        }

        const optionId = match[2];
        if (optionId === "other") {
            const [claimed] = await this.database.update(piQuestions)
                .set({
                    customPromptMessageId: -1,
                    updatedAt: this.now().toISOString(),
                })
                .where(and(
                    eq(piQuestions.id, record.id),
                    eq(piQuestions.state, "pending" satisfies QuestionState),
                    isNull(piQuestions.customPromptMessageId),
                ))
                .returning();

            if (!claimed) {
                await this.acknowledgeCallback(
                    callback.callbackId,
                    "Reply to the existing custom-answer prompt.",
                );
                return;
            }

            await this.acknowledgeCallback(callback.callbackId, "Reply to the prompt.");
            try {
                const prompt = await this.telegram.sendCustomPrompt({
                    chatId: callback.chatId,
                    requestId: record.requestId,
                    replyToMessageId: callback.messageId!,
                });
                const [saved] = await this.database.update(piQuestions)
                    .set({
                        customPromptMessageId: prompt.messageId,
                        updatedAt: this.now().toISOString(),
                    })
                    .where(and(
                        eq(piQuestions.id, record.id),
                        eq(piQuestions.state, "pending" satisfies QuestionState),
                        eq(piQuestions.customPromptMessageId, -1),
                    ))
                    .returning({ id: piQuestions.id });

                if (!saved) {
                    await this.sendNotice({
                        chatId: callback.chatId,
                        text: "This question was closed before the prompt was ready.",
                        replyToMessageId: prompt.messageId,
                    });
                }
            } catch (error) {
                await this.database.update(piQuestions)
                    .set({
                        customPromptMessageId: null,
                        updatedAt: this.now().toISOString(),
                    })
                    .where(and(
                        eq(piQuestions.id, record.id),
                        eq(piQuestions.customPromptMessageId, -1),
                    ));
                console.error("Pi relay failed to send custom-answer prompt", {
                    requestId: record.requestId,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
            return;
        }

        const options = record.optionsJson
            ? JSON.parse(record.optionsJson) as PiQuestionOption[]
            : [];
        const selectedOption = options.find((option) => (
            option.id === optionId && option.isOther !== true
        ));
        if (!selectedOption) {
            await this.acknowledgeCallback(callback.callbackId, "Invalid answer.", true);
            return;
        }

        const answeredAt = this.now().toISOString();
        const [answered] = await this.database.update(piQuestions)
            .set({
                state: "answered" satisfies QuestionState,
                answerKind: "option",
                answerOptionId: optionId,
                answerText: null,
                answeredAt,
                updatedAt: answeredAt,
            })
            .where(and(
                eq(piQuestions.id, record.id),
                eq(piQuestions.state, "pending" satisfies QuestionState),
            ))
            .returning();

        if (!answered) {
            await this.acknowledgeCallback(callback.callbackId, "Already closed.");
            return;
        }

        await this.acknowledgeCallback(callback.callbackId, "Answer recorded.");
        this.wakeWaiters(record.requestId);
        await this.editTerminalQuestion(
            answered,
            `Selected: ${selectedOption.id}. ${sanitizeTelegramText(selectedOption.label)}`,
        );
        console.info("Pi relay question answered by option", {
            requestId: record.requestId,
            optionId,
        });
    }

    async handleMessage(message: PiRelayMessage): Promise<boolean> {
        if (
            message.chatId !== this.config.ownerChatId
            || message.userId !== this.config.ownerUserId
            || message.replyToMessageId === undefined
        ) {
            return false;
        }

        const rows = await this.database.select()
            .from(piQuestions)
            .where(and(
                eq(piQuestions.state, "pending" satisfies QuestionState),
                eq(piQuestions.telegramChatId, message.chatId),
                eq(piQuestions.customPromptMessageId, message.replyToMessageId),
            ))
            .limit(1);
        const record = rows[0];
        if (!record) {
            return false;
        }

        if (message.forwarded) {
            await this.sendNotice({
                chatId: message.chatId,
                text: "Please type the answer yourself instead of forwarding it.",
                replyToMessageId: message.messageId,
            });
            return true;
        }

        const answerText = message.text?.trim() ?? "";
        if (!answerText) {
            await this.sendNotice({
                chatId: message.chatId,
                text: "The custom answer cannot be empty. Please reply with text.",
                replyToMessageId: message.messageId,
            });
            return true;
        }
        if (answerText.length > 4_000) {
            await this.sendNotice({
                chatId: message.chatId,
                text: "The custom answer must be at most 4,000 characters.",
                replyToMessageId: message.messageId,
            });
            return true;
        }

        const answeredAt = this.now().toISOString();
        const [answered] = await this.database.update(piQuestions)
            .set({
                state: "answered" satisfies QuestionState,
                answerKind: "custom",
                answerOptionId: null,
                answerText,
                answeredAt,
                updatedAt: answeredAt,
            })
            .where(and(
                eq(piQuestions.id, record.id),
                eq(piQuestions.state, "pending" satisfies QuestionState),
            ))
            .returning();

        if (!answered) {
            await this.sendNotice({
                chatId: message.chatId,
                text: "This question was already closed.",
                replyToMessageId: message.messageId,
            });
            return true;
        }

        this.wakeWaiters(record.requestId);
        await Promise.all([
            this.editTerminalQuestion(answered, "Custom answer received."),
            this.sendNotice({
                chatId: message.chatId,
                text: "Answer recorded.",
                replyToMessageId: message.messageId,
            }),
        ]);
        console.info("Pi relay question answered with custom text", {
            requestId: record.requestId,
        });
        return true;
    }

    private async acceptQuestion(request: Request): Promise<Response> {
        const question = validateQuestion(await readJsonBody(request));
        const payloadJson = JSON.stringify(question);
        const payloadHash = digest(payloadJson).toString("hex");
        const now = this.now();
        const expiresAt = new Date(
            now.getTime() + (this.config.expiryHours * 60 * 60 * 1_000),
        );

        const [inserted] = await this.database.insert(piQuestions)
            .values({
                requestId: question.requestId,
                protocolVersion: question.version,
                toolCallId: question.toolCallId,
                sessionId: question.sessionId,
                sessionName: question.sessionName,
                cwd: question.cwd,
                question: question.question,
                optionsJson: JSON.stringify(question.options),
                payloadJson,
                payloadHash,
                state: "pending" satisfies QuestionState,
                createdAt: now.toISOString(),
                updatedAt: now.toISOString(),
                expiresAt: expiresAt.toISOString(),
                telegramChatId: this.config.ownerChatId,
                deliveryState: "queued" satisfies DeliveryState,
                nextDeliveryAt: now.toISOString(),
            })
            .onConflictDoNothing({ target: piQuestions.requestId })
            .returning({ id: piQuestions.id });

        if (!inserted) {
            const existing = await this.findByRequestId(question.requestId);
            if (!existing) {
                throw new Error(`Question ${question.requestId} disappeared after conflict`);
            }
            if (existing.payloadHash !== null && existing.payloadHash !== payloadHash) {
                console.warn("Pi relay question conflicted", {
                    requestId: question.requestId,
                });
                return jsonResponse({ error: "requestId already has a different payload" }, 409);
            }
            console.info("Pi relay question deduplicated", {
                requestId: question.requestId,
                state: existing.state,
            });
            return new Response(null, { status: 202 });
        }

        console.info("Pi relay question accepted", {
            requestId: question.requestId,
            sessionId: question.sessionId,
        });
        queueMicrotask(() => {
            void this.processDeliveryQueue();
        });
        return new Response(null, { status: 202 });
    }

    private async waitForAnswer(
        request: Request,
        requestId: string,
        waitValue: string | null,
    ): Promise<Response> {
        const requestedWait = waitValue === null ? 0 : Number(waitValue);
        if (!Number.isFinite(requestedWait) || requestedWait < 0) {
            throw new HttpError(400, "wait must be a non-negative number");
        }
        const waitMilliseconds = Math.min(30, requestedWait) * 1_000;
        const initial = await this.findByRequestId(requestId);
        if (!initial) {
            return jsonResponse({ error: "question not found" }, 404);
        }
        if (initial.state !== "pending") {
            return terminalResponse(initial);
        }
        if (waitMilliseconds === 0) {
            return new Response(null, { status: 204 });
        }

        await new Promise<void>((resolve) => {
            const requestWaiters = this.waiters.get(requestId) ?? new Set<() => void>();
            this.waiters.set(requestId, requestWaiters);

            let timer: ReturnType<typeof setTimeout>;
            const finish = () => {
                clearTimeout(timer);
                request.signal.removeEventListener("abort", finish);
                requestWaiters.delete(finish);
                if (requestWaiters.size === 0) {
                    this.waiters.delete(requestId);
                }
                resolve();
            };

            requestWaiters.add(finish);
            request.signal.addEventListener("abort", finish, { once: true });
            timer = setTimeout(finish, waitMilliseconds);

            void this.findByRequestId(requestId).then((current) => {
                if (!current || current.state !== "pending") {
                    finish();
                }
            }).catch(finish);
        });

        const final = await this.findByRequestId(requestId);
        if (!final) {
            return jsonResponse({ error: "question not found" }, 404);
        }
        if (final.state === "pending") {
            return new Response(null, { status: 204 });
        }
        return terminalResponse(final);
    }

    private async cancelQuestion(
        request: Request,
        requestId: string,
    ): Promise<Response> {
        const value = await readJsonBody(request);
        if (!isRecord(value)) {
            throw new HttpError(400, "request body must be a JSON object");
        }
        const reason = value.reason;
        const closeReasons: CloseReason[] = [
            "answered_local",
            "dismissed",
            "cancelled",
            "shutdown",
        ];
        if (typeof reason !== "string" || !closeReasons.includes(reason as CloseReason)) {
            throw new HttpError(400, "invalid cancellation reason");
        }

        const now = this.now();
        const nowIso = now.toISOString();
        const expiresAt = new Date(
            now.getTime() + (this.config.expiryHours * 60 * 60 * 1_000),
        ).toISOString();

        await this.database.insert(piQuestions)
            .values({
                requestId,
                state: "cancelled" satisfies QuestionState,
                closeReason: reason,
                createdAt: nowIso,
                updatedAt: nowIso,
                expiresAt,
                deliveryState: null,
            })
            .onConflictDoNothing({ target: piQuestions.requestId });

        const [cancelled] = await this.database.update(piQuestions)
            .set({
                state: "cancelled" satisfies QuestionState,
                closeReason: reason,
                updatedAt: nowIso,
            })
            .where(and(
                eq(piQuestions.requestId, requestId),
                eq(piQuestions.state, "pending" satisfies QuestionState),
            ))
            .returning();

        const final = cancelled ?? await this.findByRequestId(requestId);
        if (!final) {
            throw new Error(`Cancellation for ${requestId} was not persisted`);
        }
        if (final.state !== "cancelled") {
            return jsonResponse({ error: "question is already closed" }, 409);
        }

        this.wakeWaiters(requestId);
        if (cancelled) {
            void this.editTerminalQuestion(cancelled, "Closed locally.");
        }
        console.info("Pi relay question cancelled", {
            requestId,
            reason,
        });
        return new Response(null, { status: 204 });
    }

    private async findByRequestId(requestId: string): Promise<QuestionRecord | undefined> {
        const rows = await this.database.select()
            .from(piQuestions)
            .where(eq(piQuestions.requestId, requestId))
            .limit(1);
        return rows[0];
    }

    private async findById(id: number): Promise<QuestionRecord | undefined> {
        const rows = await this.database.select()
            .from(piQuestions)
            .where(eq(piQuestions.id, id))
            .limit(1);
        return rows[0];
    }

    private async acknowledgeCallback(
        callbackId: string,
        text: string,
        showAlert = false,
    ): Promise<void> {
        try {
            await this.telegram.answerCallback({
                callbackId,
                text,
                ...(showAlert ? { showAlert: true } : {}),
            });
        } catch (error) {
            console.error("Pi relay failed to acknowledge Telegram callback", {
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    private async sendNotice(
        input: Parameters<PiRelayTelegram["sendNotice"]>[0],
    ): Promise<void> {
        try {
            await this.telegram.sendNotice(input);
        } catch (error) {
            console.error("Pi relay failed to send Telegram notice", {
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    private wakeWaiters(requestId: string): void {
        for (const waiter of this.waiters.get(requestId) ?? []) {
            waiter();
        }
    }

    private async editTerminalQuestion(
        record: QuestionRecord,
        statusText: string,
    ): Promise<void> {
        if (!record.telegramChatId || !record.telegramMessageId || !record.payloadJson) {
            return;
        }

        const attemptAt = this.now();
        const [claimed] = await this.database.update(piQuestions)
            .set({
                telegramEditAttempts: sql`${piQuestions.telegramEditAttempts} + 1`,
                nextTelegramEditAt: new Date(
                    attemptAt.getTime()
                    + deliveryRetryDelay(record.telegramEditAttempts + 1),
                ).toISOString(),
                updatedAt: attemptAt.toISOString(),
            })
            .where(and(
                eq(piQuestions.id, record.id),
                isNull(piQuestions.telegramClosedAt),
            ))
            .returning();
        if (!claimed) {
            return;
        }

        try {
            const question = JSON.parse(record.payloadJson) as PiRemoteQuestion;
            const safeStatusText = sanitizeTelegramText(statusText);
            const questionText = truncate(
                formatQuestion(question),
                MAX_TELEGRAM_MESSAGE_LENGTH - safeStatusText.length - 2,
            );
            await this.telegram.editQuestion({
                chatId: record.telegramChatId,
                messageId: record.telegramMessageId,
                text: `${questionText}\n\n${safeStatusText}`,
            });
            const closedAt = this.now().toISOString();
            await this.database.update(piQuestions)
                .set({
                    telegramClosedAt: closedAt,
                    nextTelegramEditAt: null,
                    updatedAt: closedAt,
                })
                .where(eq(piQuestions.id, record.id));
        } catch (error) {
            console.error("Pi relay failed to edit terminal Telegram question", {
                requestId: record.requestId,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    private async processDeliveryQueue(): Promise<void> {
        if (this.processingDeliveries) {
            return;
        }
        this.processingDeliveries = true;

        try {
            const now = this.now().toISOString();
            const candidates = await this.database.select()
                .from(piQuestions)
                .where(and(
                    eq(piQuestions.state, "pending" satisfies QuestionState),
                    inArray(piQuestions.deliveryState, [
                        "queued" satisfies DeliveryState,
                        "failed" satisfies DeliveryState,
                    ]),
                    or(
                        isNull(piQuestions.nextDeliveryAt),
                        lte(piQuestions.nextDeliveryAt, now),
                    ),
                ))
                .limit(10);

            for (const candidate of candidates) {
                await this.deliverQuestion(candidate);
            }
        } catch (error) {
            console.error("Pi relay delivery worker failed:", error);
        } finally {
            this.processingDeliveries = false;
        }
    }

    private async runMaintenance(): Promise<void> {
        if (this.processingMaintenance) {
            return;
        }
        this.processingMaintenance = true;

        try {
            await this.expireQuestions();
            await this.processDeliveryQueue();
            await this.repairTerminalTelegramMessages();
            await this.cleanupOldQuestions();
        } catch (error) {
            console.error("Pi relay maintenance failed:", error);
        } finally {
            this.processingMaintenance = false;
        }
    }

    private async expireQuestions(): Promise<void> {
        const expiredAt = this.now().toISOString();
        const expired = await this.database.update(piQuestions)
            .set({
                state: "expired" satisfies QuestionState,
                updatedAt: expiredAt,
            })
            .where(and(
                eq(piQuestions.state, "pending" satisfies QuestionState),
                lte(piQuestions.expiresAt, expiredAt),
            ))
            .returning();

        for (const record of expired) {
            this.wakeWaiters(record.requestId);
            await this.editTerminalQuestion(record, "Question expired.");
            console.info("Pi relay question expired", {
                requestId: record.requestId,
            });
        }
    }

    private async cleanupOldQuestions(): Promise<void> {
        const cutoff = new Date(
            this.now().getTime() - (this.config.retentionHours * 60 * 60 * 1_000),
        ).toISOString();
        await this.database.delete(piQuestions)
            .where(and(
                ne(piQuestions.state, "pending" satisfies QuestionState),
                lte(piQuestions.expiresAt, cutoff),
            ));
    }

    private async repairTerminalTelegramMessages(): Promise<void> {
        const now = this.now().toISOString();
        const records = await this.database.select()
            .from(piQuestions)
            .where(and(
                ne(piQuestions.state, "pending" satisfies QuestionState),
                isNotNull(piQuestions.telegramMessageId),
                isNull(piQuestions.telegramClosedAt),
                or(
                    isNull(piQuestions.nextTelegramEditAt),
                    lte(piQuestions.nextTelegramEditAt, now),
                ),
            ))
            .limit(10);

        for (const record of records) {
            await this.editTerminalQuestion(record, terminalStatusText(record));
        }
    }

    private async deliverQuestion(candidate: QuestionRecord): Promise<void> {
        const now = this.now().toISOString();
        const [claimed] = await this.database.update(piQuestions)
            .set({
                deliveryState: "sending" satisfies DeliveryState,
                deliveryAttempts: sql`${piQuestions.deliveryAttempts} + 1`,
                updatedAt: now,
            })
            .where(and(
                eq(piQuestions.id, candidate.id),
                eq(piQuestions.state, "pending" satisfies QuestionState),
                inArray(piQuestions.deliveryState, [
                    "queued" satisfies DeliveryState,
                    "failed" satisfies DeliveryState,
                ]),
            ))
            .returning();

        if (!claimed) {
            return;
        }

        try {
            const telegramQuestion = createTelegramQuestion(claimed);
            const delivered = await this.telegram.sendQuestion(telegramQuestion);
            const deliveredAt = this.now().toISOString();
            const [saved] = await this.database.update(piQuestions)
                .set({
                    deliveryState: "delivered" satisfies DeliveryState,
                    telegramMessageId: delivered.messageId,
                    deliveredAt,
                    nextDeliveryAt: null,
                    lastDeliveryError: null,
                    updatedAt: deliveredAt,
                })
                .where(eq(piQuestions.id, claimed.id))
                .returning();
            console.info("Pi relay Telegram delivery succeeded", {
                requestId: claimed.requestId,
                messageId: delivered.messageId,
            });
            if (saved && saved.state !== "pending") {
                await this.editTerminalQuestion(saved, terminalStatusText(saved));
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const failedAt = this.now();
            await this.database.update(piQuestions)
                .set({
                    deliveryState: "failed" satisfies DeliveryState,
                    lastDeliveryError: truncate(message, 1_000),
                    nextDeliveryAt: new Date(
                        failedAt.getTime() + deliveryRetryDelay(claimed.deliveryAttempts),
                    ).toISOString(),
                    updatedAt: failedAt.toISOString(),
                })
                .where(and(
                    eq(piQuestions.id, claimed.id),
                    eq(piQuestions.state, "pending" satisfies QuestionState),
                ));
            console.error("Pi relay Telegram delivery failed", {
                requestId: claimed.requestId,
                attempt: claimed.deliveryAttempts,
            });
        }
    }
}

export function createPiQuestionRelay(
    options: CreatePiQuestionRelayOptions,
): PiQuestionRelay {
    return new DefaultPiQuestionRelay(options);
}
