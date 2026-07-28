import { createClient } from "@libsql/client";
import { afterEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import * as schema from "../db/schema";
import {
    createPiQuestionRelay,
    type PiRelayTelegram,
    type TelegramQuestion,
} from ".";

const relayToken = "test-relay-token";
const ownerChatId = "42";
const ownerUserId = "42";

const validQuestion = {
    version: 1,
    requestId: "aa689fa5-8ed5-4e7b-9762-74e7377984ef",
    toolCallId: "tool-call-1",
    sessionId: "session-1",
    sessionName: "Test session",
    createdAt: "2026-07-28T12:00:00.000Z",
    cwd: "/tmp/project",
    question: "Which implementation should I use?",
    options: [
        {
            id: "1",
            label: "Long polling",
            description: "Outbound connections only",
        },
        {
            id: "2",
            label: "Callback server",
            description: "The server connects to the Mac",
        },
        {
            id: "other",
            label: "Write my own answer…",
            isOther: true,
        },
    ],
};

class FakeTelegram implements PiRelayTelegram {
    questions: TelegramQuestion[] = [];
    questionSendAttempts = 0;
    questionSendFailures = 0;
    editFailures = 0;
    prompts: Array<{ chatId: string; requestId: string; replyToMessageId: number }> = [];
    notices: Array<{ chatId: string; text: string; replyToMessageId?: number }> = [];
    edits: Array<{ chatId: string; messageId: number; text: string }> = [];
    callbackAnswers: Array<{ callbackId: string; text?: string; showAlert?: boolean }> = [];

    async sendQuestion(question: TelegramQuestion): Promise<{ messageId: number }> {
        this.questionSendAttempts += 1;
        if (this.questionSendFailures > 0) {
            this.questionSendFailures -= 1;
            throw new Error("temporary Telegram failure");
        }
        this.questions.push(question);
        return { messageId: this.questions.length };
    }

    async sendCustomPrompt(input: {
        chatId: string;
        requestId: string;
        replyToMessageId: number;
    }): Promise<{ messageId: number }> {
        this.prompts.push(input);
        return { messageId: 100 + this.prompts.length };
    }

    async sendNotice(input: {
        chatId: string;
        text: string;
        replyToMessageId?: number;
    }): Promise<void> {
        this.notices.push(input);
    }

    async editQuestion(input: {
        chatId: string;
        messageId: number;
        text: string;
    }): Promise<void> {
        if (this.editFailures > 0) {
            this.editFailures -= 1;
            throw new Error("temporary Telegram edit failure");
        }
        this.edits.push(input);
    }

    async answerCallback(input: {
        callbackId: string;
        text?: string;
        showAlert?: boolean;
    }): Promise<void> {
        this.callbackAnswers.push(input);
    }
}

const cleanupCallbacks: Array<() => Promise<void>> = [];

afterEach(async () => {
    await Promise.all(cleanupCallbacks.splice(0).map((cleanup) => cleanup()));
});

async function createTestRelay(options: {
    config?: Partial<{
        expiryHours: number;
        retentionHours: number;
    }>;
    workerIntervalMs?: number;
} = {}) {
    const client = createClient({ url: "file::memory:" });
    const database = drizzle(client, { schema });
    await migrate(database, { migrationsFolder: "drizzle" });

    const telegram = new FakeTelegram();
    const relay = createPiQuestionRelay({
        database,
        telegram,
        config: {
            token: relayToken,
            ownerChatId,
            ownerUserId,
            hostname: "127.0.0.1",
            port: 0,
            expiryHours: options.config?.expiryHours ?? 24,
            retentionHours: options.config?.retentionHours ?? 168,
        },
        workerIntervalMs: options.workerIntervalMs ?? 10,
    });
    const { url } = await relay.start();

    cleanupCallbacks.push(async () => {
        await relay.stop();
        client.close();
    });

    return { relay, telegram, url };
}

function relayRequest(url: string, path: string, init: RequestInit = {}) {
    return fetch(`${url}${path}`, {
        ...init,
        headers: {
            authorization: `Bearer ${relayToken}`,
            ...init.headers,
        },
    });
}

describe("Pi question relay HTTP interface", () => {
    test("health is public but every relay route requires the shared bearer token", async () => {
        const { url } = await createTestRelay();

        expect((await fetch(`${url}/healthz`)).status).toBe(200);
        expect((await fetch(`${url}/v1/pi/questions`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify(validQuestion),
        })).status).toBe(401);
        expect((await fetch(`${url}/v1/pi/questions`, {
            method: "POST",
            headers: {
                authorization: "Bearer wrong-token",
                "content-type": "application/json",
            },
            body: JSON.stringify(validQuestion),
        })).status).toBe(401);
    });

    test("an authenticated question is durably accepted and delivered", async () => {
        const { telegram, url } = await createTestRelay();

        const response = await relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify(validQuestion),
        });

        expect(response.status).toBe(202);

        for (let attempt = 0; attempt < 50 && telegram.questions.length === 0; attempt++) {
            await Bun.sleep(10);
        }

        expect(telegram.questions).toHaveLength(1);
        expect(telegram.questions[0]?.requestId).toBe(validQuestion.requestId);
        expect(telegram.questions[0]?.buttons.map((button) => button.optionId)).toEqual([
            "1",
            "2",
            "other",
        ]);
    });

    test("duplicate payloads deduplicate while conflicting payloads return 409", async () => {
        const { telegram, url } = await createTestRelay();
        const publish = (body: unknown = validQuestion) => relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify(body),
        });

        expect((await publish()).status).toBe(202);
        expect((await publish({
            ...validQuestion,
            additiveFutureField: "ignored",
        })).status).toBe(202);
        expect((await relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify({
                ...validQuestion,
                question: "A conflicting question",
            }),
        })).status).toBe(409);

        for (let attempt = 0; attempt < 50 && telegram.questions.length === 0; attempt++) {
            await Bun.sleep(10);
        }
        expect(telegram.questions).toHaveLength(1);
    });

    test("malformed requests and unsupported versions are rejected", async () => {
        const { url } = await createTestRelay();

        expect((await relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: "{",
        })).status).toBe(400);
        expect((await relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify({
                ...validQuestion,
                version: 2,
            }),
        })).status).toBe(400);
        expect((await relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify({
                ...validQuestion,
                options: validQuestion.options.slice(0, -1),
            }),
        })).status).toBe(400);
        expect((await relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify({
                ...validQuestion,
                question: "x".repeat(256 * 1_024),
            }),
        })).status).toBe(413);
    });

    test("a pending URL-encoded question holds the long poll before returning 204", async () => {
        const { url } = await createTestRelay();
        const question = {
            ...validQuestion,
            requestId: "request with spaces",
        };
        await relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify(question),
        });

        const startedAt = performance.now();
        const answer = await relayRequest(
            url,
            `/v1/pi/questions/${encodeURIComponent(question.requestId)}/answer?wait=0.03`,
        );
        const elapsed = performance.now() - startedAt;

        expect(answer.status).toBe(204);
        expect(elapsed).toBeGreaterThanOrEqual(20);
    });

    test("a cancellation tombstone prevents a late POST from resurrecting a question", async () => {
        const { telegram, url } = await createTestRelay();

        const cancellation = await relayRequest(
            url,
            `/v1/pi/questions/${encodeURIComponent(validQuestion.requestId)}`,
            {
                method: "DELETE",
                headers: {
                    "content-type": "application/json",
                },
                body: JSON.stringify({ reason: "answered_local" }),
            },
        );
        expect(cancellation.status).toBe(204);
        expect((await relayRequest(
            url,
            `/v1/pi/questions/${encodeURIComponent(validQuestion.requestId)}`,
            {
                method: "DELETE",
                headers: {
                    "content-type": "application/json",
                },
                body: JSON.stringify({ reason: "answered_local" }),
            },
        )).status).toBe(204);

        const publish = await relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify(validQuestion),
        });
        expect(publish.status).toBe(202);

        await Bun.sleep(30);
        expect(telegram.questions).toHaveLength(0);

        const answer = await relayRequest(
            url,
            `/v1/pi/questions/${encodeURIComponent(validQuestion.requestId)}/answer?wait=0`,
        );
        expect(answer.status).toBe(200);
        expect(await answer.json()).toEqual({ status: "cancelled" });
    });

    test("an owner option callback atomically answers and wakes a long poll", async () => {
        const { relay, telegram, url } = await createTestRelay();
        await relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify(validQuestion),
        });

        for (let attempt = 0; attempt < 50 && telegram.questions.length === 0; attempt++) {
            await Bun.sleep(10);
        }
        const option = telegram.questions[0]?.buttons[1];
        expect(option).toBeDefined();

        const answerPromise = relayRequest(
            url,
            `/v1/pi/questions/${encodeURIComponent(validQuestion.requestId)}/answer?wait=1`,
        );
        await Bun.sleep(20);
        await relay.handleCallback({
            callbackId: "callback-1",
            data: option!.callbackData,
            chatId: ownerChatId,
            userId: ownerUserId,
            messageId: 1,
        });

        const answer = await answerPromise;
        expect(answer.status).toBe(200);
        expect(await answer.json()).toEqual({
            status: "answered",
            answer: {
                kind: "option",
                optionId: "2",
            },
        });
        expect(telegram.callbackAnswers).toEqual([
            {
                callbackId: "callback-1",
                text: "Answer recorded.",
            },
        ]);
        expect(telegram.edits).toHaveLength(1);
        expect(telegram.edits[0]?.text).toContain("Selected: 2. Callback server");
    });

    test("unauthorized and invalid callbacks cannot answer a question", async () => {
        const { relay, telegram, url } = await createTestRelay();
        await relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify(validQuestion),
        });
        for (let attempt = 0; attempt < 50 && telegram.questions.length === 0; attempt++) {
            await Bun.sleep(10);
        }

        const firstOption = telegram.questions[0]!.buttons[0]!;
        await relay.handleCallback({
            callbackId: "unauthorized",
            data: firstOption.callbackData,
            chatId: ownerChatId,
            userId: "999",
            messageId: 1,
        });
        await relay.handleCallback({
            callbackId: "invalid-option",
            data: firstOption.callbackData.replace(/:1$/, ":999"),
            chatId: ownerChatId,
            userId: ownerUserId,
            messageId: 1,
        });

        const answer = await relayRequest(
            url,
            `/v1/pi/questions/${encodeURIComponent(validQuestion.requestId)}/answer?wait=0`,
        );
        expect(answer.status).toBe(204);
        expect(telegram.edits).toHaveLength(0);
        expect(telegram.callbackAnswers.map((answer) => answer.callbackId)).toEqual([
            "unauthorized",
            "invalid-option",
        ]);
    });

    test("simultaneous Telegram answers produce exactly one immutable winner", async () => {
        const { relay, telegram, url } = await createTestRelay();
        await relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify(validQuestion),
        });
        for (let attempt = 0; attempt < 50 && telegram.questions.length === 0; attempt++) {
            await Bun.sleep(10);
        }

        const buttons = telegram.questions[0]!.buttons;
        await Promise.all([
            relay.handleCallback({
                callbackId: "answer-1",
                data: buttons[0]!.callbackData,
                chatId: ownerChatId,
                userId: ownerUserId,
                messageId: 1,
            }),
            relay.handleCallback({
                callbackId: "answer-2",
                data: buttons[1]!.callbackData,
                chatId: ownerChatId,
                userId: ownerUserId,
                messageId: 1,
            }),
        ]);

        const firstRead = await relayRequest(
            url,
            `/v1/pi/questions/${encodeURIComponent(validQuestion.requestId)}/answer?wait=0`,
        );
        const firstOutcome = await firstRead.json() as {
            status: string;
            answer: { kind: string; optionId: string };
        };
        expect(["1", "2"]).toContain(firstOutcome.answer.optionId);
        expect(telegram.edits).toHaveLength(1);

        await relay.handleCallback({
            callbackId: "late-answer",
            data: buttons[firstOutcome.answer.optionId === "1" ? 1 : 0]!.callbackData,
            chatId: ownerChatId,
            userId: ownerUserId,
            messageId: 1,
        });
        const secondRead = await relayRequest(
            url,
            `/v1/pi/questions/${encodeURIComponent(validQuestion.requestId)}/answer?wait=0`,
        );
        expect(await secondRead.json()).toEqual(firstOutcome);
        expect(telegram.edits).toHaveLength(1);
    });

    test("a Telegram answer racing DELETE leaves one immutable terminal state", async () => {
        const { relay, telegram, url } = await createTestRelay();
        await relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify(validQuestion),
        });
        for (let attempt = 0; attempt < 50 && telegram.questions.length === 0; attempt++) {
            await Bun.sleep(10);
        }

        const firstOption = telegram.questions[0]!.buttons[0]!;
        const [, cancellation] = await Promise.all([
            relay.handleCallback({
                callbackId: "racing-answer",
                data: firstOption.callbackData,
                chatId: ownerChatId,
                userId: ownerUserId,
                messageId: 1,
            }),
            relayRequest(
                url,
                `/v1/pi/questions/${encodeURIComponent(validQuestion.requestId)}`,
                {
                    method: "DELETE",
                    headers: {
                        "content-type": "application/json",
                    },
                    body: JSON.stringify({ reason: "answered_local" }),
                },
            ),
        ]);

        const firstRead = await relayRequest(
            url,
            `/v1/pi/questions/${encodeURIComponent(validQuestion.requestId)}/answer?wait=0`,
        );
        const firstOutcome = await firstRead.json() as { status: string };
        expect(["answered", "cancelled"]).toContain(firstOutcome.status);
        expect([204, 409]).toContain(cancellation.status);

        await relay.handleCallback({
            callbackId: "late-racing-answer",
            data: firstOption.callbackData,
            chatId: ownerChatId,
            userId: ownerUserId,
            messageId: 1,
        });
        const secondRead = await relayRequest(
            url,
            `/v1/pi/questions/${encodeURIComponent(validQuestion.requestId)}/answer?wait=0`,
        );
        expect(await secondRead.json()).toEqual(firstOutcome);
    });

    test("a custom answer is accepted only as an explicit owner reply to its prompt", async () => {
        const { relay, telegram, url } = await createTestRelay();
        await relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify(validQuestion),
        });

        for (let attempt = 0; attempt < 50 && telegram.questions.length === 0; attempt++) {
            await Bun.sleep(10);
        }
        const customOption = telegram.questions[0]?.buttons.at(-1);
        expect(customOption?.optionId).toBe("other");

        await relay.handleCallback({
            callbackId: "callback-other",
            data: customOption!.callbackData,
            chatId: ownerChatId,
            userId: ownerUserId,
            messageId: 1,
        });
        expect(telegram.prompts).toHaveLength(1);

        expect(await relay.handleMessage({
            chatId: ownerChatId,
            userId: ownerUserId,
            messageId: 200,
            text: "Unrelated owner message",
            forwarded: false,
        })).toBe(false);

        expect(await relay.handleMessage({
            chatId: ownerChatId,
            userId: ownerUserId,
            messageId: 201,
            replyToMessageId: 101,
            text: "   ",
            forwarded: false,
        })).toBe(true);
        expect(await relay.handleMessage({
            chatId: ownerChatId,
            userId: ownerUserId,
            messageId: 202,
            replyToMessageId: 101,
            text: "Forwarded answer",
            forwarded: true,
        })).toBe(true);
        expect(await relay.handleMessage({
            chatId: ownerChatId,
            userId: ownerUserId,
            messageId: 203,
            replyToMessageId: 101,
            text: "x".repeat(4_001),
            forwarded: false,
        })).toBe(true);
        expect((await relayRequest(
            url,
            `/v1/pi/questions/${encodeURIComponent(validQuestion.requestId)}/answer?wait=0`,
        )).status).toBe(204);

        expect(await relay.handleMessage({
            chatId: ownerChatId,
            userId: ownerUserId,
            messageId: 204,
            replyToMessageId: 101,
            text: "  Use long polling, with a configurable timeout.  ",
            forwarded: false,
        })).toBe(true);

        const answer = await relayRequest(
            url,
            `/v1/pi/questions/${encodeURIComponent(validQuestion.requestId)}/answer?wait=0`,
        );
        expect(await answer.json()).toEqual({
            status: "answered",
            answer: {
                kind: "custom",
                text: "Use long polling, with a configurable timeout.",
            },
        });
        expect(telegram.edits.at(-1)?.text).toContain("Custom answer received.");
    });

    test("Telegram presentation is safely bounded while the full payload remains answerable", async () => {
        const { telegram, url } = await createTestRelay();
        const oversizedQuestion = {
            ...validQuestion,
            question: `<unsafe>&${"q".repeat(8_000)}`,
            options: validQuestion.options.map((option) => ({
                ...option,
                label: `${option.label}${"x".repeat(200)}`,
            })),
        };
        expect((await relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify(oversizedQuestion),
        })).status).toBe(202);

        for (let attempt = 0; attempt < 50 && telegram.questions.length === 0; attempt++) {
            await Bun.sleep(10);
        }
        const delivered = telegram.questions[0]!;
        expect(Array.from(delivered.text).length).toBeLessThanOrEqual(4_096);
        for (const button of delivered.buttons) {
            expect(Array.from(button.text).length).toBeLessThanOrEqual(64);
            expect(new TextEncoder().encode(button.callbackData).byteLength).toBeLessThanOrEqual(64);
        }
    });

    test("expiry wakes a long poll and disables the stale Telegram question", async () => {
        const { telegram, url } = await createTestRelay({
            config: {
                expiryHours: 0.00001,
            },
            workerIntervalMs: 5,
        });
        await relayRequest(url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify(validQuestion),
        });

        for (let attempt = 0; attempt < 50 && telegram.questions.length === 0; attempt++) {
            await Bun.sleep(5);
        }
        const answer = await relayRequest(
            url,
            `/v1/pi/questions/${encodeURIComponent(validQuestion.requestId)}/answer?wait=1`,
        );

        expect(answer.status).toBe(200);
        expect(await answer.json()).toEqual({ status: "expired" });
        expect(telegram.edits.at(-1)?.text).toContain("Question expired.");
    });

    test("an answer survives a relay restart and remains collectable", async () => {
        const client = createClient({ url: "file::memory:" });
        const database = drizzle(client, { schema });
        await migrate(database, { migrationsFolder: "drizzle" });
        const config = {
            token: relayToken,
            ownerChatId,
            ownerUserId,
            hostname: "127.0.0.1",
            port: 0,
            expiryHours: 24,
            retentionHours: 168,
        };
        const firstTelegram = new FakeTelegram();
        firstTelegram.editFailures = 1;
        const firstRelay = createPiQuestionRelay({
            database,
            telegram: firstTelegram,
            config,
            workerIntervalMs: 5,
        });
        let secondRelay: ReturnType<typeof createPiQuestionRelay> | undefined;
        cleanupCallbacks.push(async () => {
            await firstRelay.stop();
            await secondRelay?.stop();
            client.close();
        });

        const firstServer = await firstRelay.start();
        await relayRequest(firstServer.url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify(validQuestion),
        });
        for (
            let attempt = 0;
            attempt < 50 && firstTelegram.questions.length === 0;
            attempt++
        ) {
            await Bun.sleep(5);
        }
        await firstRelay.handleCallback({
            callbackId: "answer-before-restart",
            data: firstTelegram.questions[0]!.buttons[0]!.callbackData,
            chatId: ownerChatId,
            userId: ownerUserId,
            messageId: 1,
        });
        await firstRelay.stop();

        const secondTelegram = new FakeTelegram();
        secondRelay = createPiQuestionRelay({
            database,
            telegram: secondTelegram,
            config,
            now: () => new Date(Date.now() + 2_000),
            workerIntervalMs: 5,
        });
        const secondServer = await secondRelay.start();
        const answer = await relayRequest(
            secondServer.url,
            `/v1/pi/questions/${encodeURIComponent(validQuestion.requestId)}/answer?wait=0`,
        );

        expect(await answer.json()).toEqual({
            status: "answered",
            answer: {
                kind: "option",
                optionId: "1",
            },
        });
        for (
            let attempt = 0;
            attempt < 50 && secondTelegram.edits.length === 0;
            attempt++
        ) {
            await Bun.sleep(5);
        }
        expect(secondTelegram.questions).toHaveLength(0);
        expect(secondTelegram.edits).toHaveLength(1);
        expect(secondTelegram.edits[0]?.text).toContain("Selected: 1. Long polling");
    });

    test("failed Telegram delivery resumes after a relay restart", async () => {
        const client = createClient({ url: "file::memory:" });
        const database = drizzle(client, { schema });
        await migrate(database, { migrationsFolder: "drizzle" });
        const config = {
            token: relayToken,
            ownerChatId,
            ownerUserId,
            hostname: "127.0.0.1",
            port: 0,
            expiryHours: 24,
            retentionHours: 168,
        };
        const firstTelegram = new FakeTelegram();
        firstTelegram.questionSendFailures = 1;
        const firstRelay = createPiQuestionRelay({
            database,
            telegram: firstTelegram,
            config,
            workerIntervalMs: 5,
        });
        let secondRelay: ReturnType<typeof createPiQuestionRelay> | undefined;
        cleanupCallbacks.push(async () => {
            await firstRelay.stop();
            await secondRelay?.stop();
            client.close();
        });

        const firstServer = await firstRelay.start();
        await relayRequest(firstServer.url, "/v1/pi/questions", {
            method: "POST",
            headers: {
                "content-type": "application/json",
            },
            body: JSON.stringify(validQuestion),
        });
        for (
            let attempt = 0;
            attempt < 50 && firstTelegram.questionSendAttempts === 0;
            attempt++
        ) {
            await Bun.sleep(5);
        }
        expect(firstTelegram.questionSendAttempts).toBe(1);
        await firstRelay.stop();

        const secondTelegram = new FakeTelegram();
        secondRelay = createPiQuestionRelay({
            database,
            telegram: secondTelegram,
            config,
            now: () => new Date(Date.now() + 2_000),
            workerIntervalMs: 5,
        });
        await secondRelay.start();
        for (
            let attempt = 0;
            attempt < 50 && secondTelegram.questions.length === 0;
            attempt++
        ) {
            await Bun.sleep(5);
        }

        expect(secondTelegram.questions).toHaveLength(1);
        expect(secondTelegram.questions[0]?.requestId).toBe(validQuestion.requestId);
    });
});
