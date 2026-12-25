import { createClient } from "@libsql/client";
import { isStepCount, streamText, tool, wrapLanguageModel, type LanguageModel, type ModelMessage } from "ai";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createApprovalGate } from "../approvals";
import * as schema from "../db/schema";
import { PermanentError } from "../errors";
import { streamTurn } from "../streaming";
import { createChatGpt, withoutChatGptParts } from "./model";
import { createChatGptSession } from "./session";
import { startSignIn } from "./sign_in";

const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = { ...await exportJWK(publicKey), kid: "test", alg: "RS256" };

/** Listed under "Unsupported fields" on OpenAI's "Preview limitations" page. */
const UNSUPPORTED_FIELDS = [
    "background", "conversation", "max_output_tokens", "max_tool_calls", "metadata", "moderation", "multi_agent",
    "previous_response_id", "prompt", "prompt_cache_retention", "safety_identifier", "temperature", "top_logprobs",
    "top_p", "truncation", "user",
];

const responsesBody = z.looseObject({
    store: z.literal(false),
    stream: z.literal(true),
    prompt_cache_key: z.literal("michal-owner"),
    tools: z.array(z.object({
        type: z.literal("namespace"),
        tools: z.array(z.looseObject({ name: z.string(), strict: z.literal(false) })),
    })).optional(),
    input: z.array(z.union([
        z.looseObject({ role: z.enum(["developer", "user", "assistant"]) }),
        z.looseObject({ type: z.literal("reasoning"), encrypted_content: z.string() }),
        z.looseObject({ type: z.literal("function_call"), namespace: z.literal("bot"), call_id: z.string() }),
        z.looseObject({ type: z.literal("function_call_output"), call_id: z.string() }),
    ])),
}).refine((body) => !UNSUPPORTED_FIELDS.some((field) => field in body));

type Events = Array<{ type: string } & Record<string, unknown>>;

const completed = (item: object): Events => [
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } },
];
const says = (text: string): Events => [
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } },
    { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, delta: text },
    ...completed({ type: "message", id: "msg_1" }),
];
const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "secret" };
const callsRemove: Events = [
    { type: "response.output_item.added", output_index: 0, item: reasoning },
    { type: "response.output_item.done", output_index: 0, item: reasoning },
    ...completed({
        type: "function_call",
        id: "fc_1",
        call_id: "call_abcdefghijkl",
        name: "remove",
        namespace: "bot",
        arguments: '{"id":7}',
        status: "completed",
    }),
];
const failed = (code: string): Events =>
    [{ type: "response.failed", response: { error: { code, message: "The usage limit was reached" } } }];

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A fake OpenAI that rotates refresh tokens and enforces the documented rules, with a session file of its own. */
async function setup({ expiresIn = 3_600 } = {}) {
    const directory = join(await mkdtemp(join(tmpdir(), "chatgpt-")), "data");
    await mkdir(directory);
    const path = join(directory, "chatgpt.json");

    const openai = {
        requests: [] as Array<{ path: string; parameters: Record<string, string> }>,
        refreshToken: "refresh-0",
        expiresIn,
        scope: "openid chatgpt.tokens.use.direct",
        subject: "subject-1",
        audience: undefined as string | undefined,
        nonce: "",
        beforeTokens: async (): Promise<Response | void> => {},
        replies: [] as Array<Events | Response>,
        bodies: [] as Array<z.infer<typeof responsesBody>>,
    };
    const server: Bun.Server<undefined> = Bun.serve({
        port: 0,
        routes: {
            "/.well-known/jwks.json": () => Response.json({ keys: [jwk] }),
            "/api/accounts/oauth/token": async (request) => {
                const parameters = Object.fromEntries(new URLSearchParams(await request.text()));
                openai.requests.push({ path: "token", parameters });
                const early = await openai.beforeTokens();
                if (early) return early;
                if (parameters.grant_type === "refresh_token" && parameters.refresh_token !== openai.refreshToken) {
                    return Response.json({ error: { code: "refresh_token_reused" } }, { status: 401 });
                }
                const count = openai.requests.length;
                openai.refreshToken = `refresh-${count}`;
                return Response.json({
                    access_token: `access-${count}`,
                    refresh_token: openai.refreshToken,
                    expires_in: openai.expiresIn,
                    scope: openai.scope,
                    id_token: await new SignJWT({ nonce: openai.nonce, email: "owner@example.com" })
                        .setProtectedHeader({ alg: "RS256", kid: "test" })
                        .setIssuer(server.url.origin)
                        .setSubject(openai.subject)
                        .setAudience(openai.audience ?? parameters.client_id!)
                        .setIssuedAt()
                        .setExpirationTime("1h")
                        .sign(privateKey),
                });
            },
            "/api/accounts/oauth/revoke": async (request) => {
                const parameters = Object.fromEntries(new URLSearchParams(await request.text()));
                openai.requests.push({ path: "revoke", parameters });
                return new Response();
            },
            "/v1/responses": async (request) => {
                const body = responsesBody.safeParse(await request.json());
                // Without this header, ChatGPT spreads the requests over servers that don't share a cache.
                if (request.headers.get("session-id") !== "michal-owner") {
                    return Response.json({ error: { code: "missing_session_id", message: "No session-id header" } }, { status: 400 });
                }
                if (!body.success) {
                    const error = { code: "subscription_sharing_unsupported_capability", message: body.error.message };
                    return Response.json({ error }, { status: 400 });
                }
                openai.bodies.push(body.data);
                const reply = openai.replies.shift()!;
                return reply instanceof Response ? reply : new Response(
                    reply.map((event, index) => `data: ${JSON.stringify({ sequence_number: index, ...event })}\n\n`).join(""),
                    { headers: { "content-type": "text/event-stream" } },
                );
            },
        },
    });
    cleanups.push(() => server.stop(true), () => rm(join(directory, ".."), { recursive: true }));

    // Each session stands for one process.
    const createProcess = () => createChatGptSession(path, server.url.origin);
    const session = createProcess();

    /** Plays the browser: accepts everything and returns the address it ends up at. */
    const authorize = (url: string, changes: Record<string, string> = {}) => {
        const asked = new URL(url).searchParams;
        openai.nonce = changes.nonce ?? asked.get("nonce")!;
        const isNew = asked.get("client_id") === "dynamic_agent_client";
        return `${asked.get("redirect_uri")}?${new URLSearchParams({
            code: "code-1",
            state: asked.get("state")!,
            ...(isNew ? { client_id: "oaiapp_1" } : {}),
            ...changes,
        })}`;
    };
    const signIn = async (allowBackground = false) => {
        const { url, finish } = await startSignIn(session);
        return finish(authorize(url), allowBackground);
    };
    const readFile = () => Bun.file(path).json();
    const chatGpt = createChatGpt(session, `${server.url.origin}/v1`);
    return { directory, path, openai, session, createProcess, authorize, signIn, readFile, model: chatGpt.model("gpt-5.4") };
}

describe("tokens", () => {
    // Each session opens the lock file itself, just like a separate process does.
    test("are renewed once for all requests and sessions", async () => {
        const { path, openai, session, createProcess, signIn, readFile } = await setup({ expiresIn: 60 });
        await signIn();
        openai.expiresIn = 3_600;
        openai.beforeTokens = () => Bun.sleep(30);

        const sessions = [session, session, session, createProcess(), createProcess()];
        const tokens = await Promise.all(sessions.map((process) => process.getAccessToken()));
        expect(new Set(tokens)).toEqual(new Set(["access-2"]));
        expect(openai.requests).toHaveLength(2);
        expect(openai.requests[1]!.parameters).toEqual({
            grant_type: "refresh_token",
            client_id: "oaiapp_1",
            refresh_token: "refresh-1",
            resource: "https://api.openai.com/v1",
        });
        expect((await readFile()).account.tokens.refreshToken).toBe("refresh-2");
        expect((await stat(path)).mode & 0o777).toBe(0o600);
    });

    test("survive a failed write, before and after they are renewed", async () => {
        const { directory, path, openai, session, createProcess, signIn, readFile } = await setup({ expiresIn: 60 });
        const log = spyOn(console, "error").mockImplementation(() => {});
        cleanups.push(() => log.mockRestore());
        await signIn();

        // Nothing can be saved, so the refresh token must not be used up.
        await mkdir(`${path}.tmp`);
        await expect(session.getAccessToken()).rejects.toThrow("EISDIR");
        expect(openai.requests).toHaveLength(1);
        await rm(`${path}.tmp`, { recursive: true });

        // The volume disappears while OpenAI answers. The next call saves what is only in memory.
        openai.beforeTokens = () => rename(directory, `${directory}-gone`);
        openai.expiresIn = 3_600;
        expect(await session.getAccessToken()).toBe("access-2");
        await rename(`${directory}-gone`, directory);
        expect((await readFile()).account.tokens.refreshToken).toBe("refresh-1");
        expect(await session.getAccessToken()).toBe("access-2");
        expect(await createProcess().getAccessToken()).toBe("access-2");
        expect(openai.requests).toHaveLength(2);
        expect(Bun.inspect(log.mock.calls)).not.toMatch(/(access|refresh)-\d/);
    });

    test("stay after a temporary failure, but a revoked sign-in is only tried once", async () => {
        const { openai, session, signIn, readFile } = await setup({ expiresIn: 60 });
        await signIn();

        openai.beforeTokens = async () => new Response("down", { status: 503 });
        await expect(session.getAccessToken()).rejects.toThrow("status 503");
        openai.beforeTokens = async () => {};
        expect(await session.getAccessToken()).toBe("access-3");

        openai.refreshToken = "revoked";
        await expect(session.getAccessToken()).rejects.toThrow("bun dist/chatgpt.js login");
        await expect(session.getAccessToken()).rejects.toThrow("bun dist/chatgpt.js login");
        expect(openai.requests).toHaveLength(4);
        expect((await readFile()).account).toEqual({ clientId: "oaiapp_1", subject: "subject-1" });
    });
});

describe("signing in", () => {
    test("registers the bot once, and signing out keeps only the registration", async () => {
        const { openai, session, signIn, readFile } = await setup();
        const first = new URL((await startSignIn(session)).url);
        expect(Object.fromEntries(first.searchParams)).toMatchObject({
            client_id: "dynamic_agent_client",
            agent_name_hint: "Michal Bot",
            ext_agent_host_id: expect.stringMatching(/^urn:uuid:/),
            scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
        });

        expect(await signIn(true)).toEqual({ email: "owner@example.com" });
        expect(await session.allowsBackground()).toBe(true);
        const { hostId } = await readFile();

        expect(await session.signOut()).toBe(true);
        expect(openai.requests.at(-1)).toMatchObject({ path: "revoke", parameters: { token: "refresh-1" } });
        expect(await readFile()).toEqual({
            hostId,
            allowBackground: false,
            account: { clientId: "oaiapp_1", subject: "subject-1" },
        });

        const again = new URL((await startSignIn(session)).url).searchParams;
        expect([again.get("client_id"), again.get("agent_name_hint"), again.get("prompt")]).toEqual(["oaiapp_1", null, "consent"]);
        expect(again.get("ext_agent_host_id")).toBe(hostId);
    });

    test("saves nothing unless everything checks out", async () => {
        const { openai, session, authorize, signIn, readFile } = await setup();
        await signIn();
        const before = await readFile();

        const attempt = async (changes?: Record<string, string>) => {
            const { url, finish } = await startSignIn(session);
            return finish(authorize(url, changes), true);
        };
        const pastedTooEarly = await startSignIn(session);
        await expect(pastedTooEarly.finish(pastedTooEarly.url, true)).rejects.toThrow("not the right address");
        await expect(attempt({ state: "other" })).rejects.toThrow("different sign-in attempt");
        await expect(attempt({ iss: "https://evil.example" })).rejects.toThrow("different sign-in attempt");
        await expect(attempt({ client_id: "oaiapp_2" })).rejects.toThrow("different registration");
        await expect(attempt({ error: "access_denied" })).rejects.toThrow("declined");
        expect(openai.requests).toHaveLength(1);

        await expect(attempt({ nonce: "other" })).rejects.toThrow("different sign-in attempt");
        openai.subject = "subject-2";
        await expect(attempt()).rejects.toThrow("different ChatGPT account");
        openai.subject = "subject-1";
        openai.audience = "oaiapp_2";
        await expect(attempt()).rejects.toThrow('"aud"');
        openai.audience = undefined;
        openai.scope = "openid";
        await expect(attempt()).rejects.toThrow("did not grant");
        expect(await readFile()).toEqual(before);
    });
});

/** Runs the bot's own loop with an approval, and can continue a paused run on another model. */
async function setupRun(first: LanguageModel) {
    const database = drizzle(createClient({ url: "file::memory:" }), { schema });
    await migrate(database, { migrationsFolder: "drizzle" });
    const removed: number[] = [];
    const requests: string[] = [];
    let model = first;

    const generate = (messages: ModelMessage[]) => streamTurn((hooks) => streamText({
        model,
        instructions: "Be a rat",
        messages,
        tools: {
            remove: tool({
                inputSchema: z.object({ id: z.number(), note: z.string().optional() }),
                execute: async ({ id }) => {
                    removed.push(id);
                    return "removed";
                },
            }),
        },
        toolApproval: { remove: "user-approval" },
        stopWhen: isStepCount(5),
        ...hooks,
    }));
    const gate = createApprovalGate({
        database,
        generate,
        describe: async ({ toolName }) => toolName,
        sendRequest: async ({ id }) => requests.push(id),
    });
    const run = () => gate.run([{ role: "user", content: "Remove 7" }]);
    const approveOn = async (next: LanguageModel) => {
        model = next;
        const decision = await gate.decide(requests[0]!, true);
        if (decision.status !== "resumed") throw new Error(decision.status);
        return decision.run();
    };
    return { run, approveOn, removed };
}

type MockStream = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"];
type MockPart = MockStream extends ReadableStream<infer Part> ? Part : never;

/** Another provider, which either calls the tool or says it is done. */
const createOtherModel = (reply: "calls" | "says") => new MockLanguageModelV4({
    doStream: async () => ({
        stream: convertArrayToReadableStream<MockPart>([
            ...(reply === "calls"
                ? [{ type: "tool-call" as const, toolCallId: "abcDEF123", toolName: "remove", input: '{"id":7}' }]
                : [
                    { type: "text-start" as const, id: "1" },
                    { type: "text-delta" as const, id: "1", delta: "Done" },
                    { type: "text-end" as const, id: "1" },
                ]),
            {
                type: "finish",
                finishReason: { unified: reply === "calls" ? "tool-calls" : "stop", raw: undefined },
                usage: {
                    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 1, text: 1, reasoning: 0 },
                },
            },
        ]),
    }),
});

describe("the model", () => {
    test("pauses for an approval and resumes with its reasoning", async () => {
        const { openai, model, signIn } = await setup();
        await signIn();
        openai.replies = [callsRemove, says("Done")];
        const { run, approveOn, removed } = await setupRun(model);

        expect(await run()).toMatchObject({ status: "waiting" });
        expect(await approveOn(model)).toMatchObject({ status: "done", text: "Done" });
        expect(removed).toEqual([7]);
        expect(openai.bodies.at(-1)!.input).toMatchObject([
            { role: "developer" },
            { role: "user" },
            { type: "reasoning", encrypted_content: "secret" },
            { type: "function_call", call_id: "call_abcdefghijkl" },
            { type: "function_call_output", call_id: "call_abcdefghijkl" },
        ]);
    });

    test("can take over a paused run from another provider, and the other way around", async () => {
        const { openai, model, signIn } = await setup();
        await signIn();

        openai.replies = [says("Done")];
        const toChatGpt = await setupRun(createOtherModel("calls"));
        await toChatGpt.run();
        expect(await toChatGpt.approveOn(model)).toMatchObject({ status: "done", text: "Done" });

        openai.replies = [callsRemove];
        const other = createOtherModel("says");
        const fromChatGpt = await setupRun(model);
        await fromChatGpt.run();
        const resumed = await fromChatGpt.approveOn(wrapLanguageModel({ model: other, middleware: withoutChatGptParts }));
        expect(resumed).toMatchObject({ status: "done", text: "Done" });

        const prompt = JSON.stringify(other.doStreamCalls[0]!.prompt);
        const [callId, resultId] = [...prompt.matchAll(/"toolCallId":"([^"]+)"/g)].map(([, id]) => id);
        expect(callId).toMatch(/^[a-z0-9]{9}$/);
        expect(resultId).toBe(callId!);
        expect(prompt).not.toContain("secret");
        expect([...toChatGpt.removed, ...fromChatGpt.removed]).toEqual([7, 7]);
    });

    test("reports the usage limit without asking again, before and during a reply", async () => {
        const { openai, model, signIn } = await setup();
        await signIn();
        const log = spyOn(console, "error").mockImplementation(() => {});
        cleanups.push(() => log.mockRestore());
        const { run } = await setupRun(model);

        const code = "subscription_sharing_usage_limit_exceeded";
        openai.replies = [
            Response.json({ error: { code, message: "limit" } }, { status: 429 }),
            failed(code),
            [...says("Half a sen").slice(0, 2), ...failed(code)],
        ];
        for (const requests of [1, 2, 3]) {
            await expect(run()).rejects.toThrow("https://chatgpt.com/settings/usage");
            expect(openai.bodies).toHaveLength(requests);
        }
    });

    test("asks only once when OpenAI turns a request away for good, and passes on its reason", async () => {
        const { openai, model, signIn } = await setup();
        await signIn();
        const log = spyOn(console, "error").mockImplementation(() => {});
        cleanups.push(() => log.mockRestore());
        const { run } = await setupRun(model);

        openai.replies = [
            Response.json({ detail: "region not permitted" }, { status: 403 }),
            // The SDK takes this unknown code for a server error, which it would retry.
            failed("subscription_sharing_unsupported_capability"),
        ];
        const errors = [await run().catch((error) => error), await run().catch((error) => error)];
        expect(errors.every((error) => error instanceof PermanentError)).toBe(true);
        expect(String(errors[0])).toContain("region not permitted");
        expect(openai.bodies).toHaveLength(2);
    });

    test("renews a token that OpenAI rejects early", async () => {
        const { openai, session, model, signIn } = await setup();
        await signIn();
        const log = spyOn(console, "error").mockImplementation(() => {});
        cleanups.push(() => log.mockRestore());
        const { run } = await setupRun(model);

        openai.replies = [Response.json({ detail: "bad token" }, { status: 401 }), says("Done")];
        await expect(run()).rejects.toThrow("Please try again");
        expect(await run()).toMatchObject({ text: "Done" });
        expect(await session.getAccessToken()).toBe("access-2");
    });
});
