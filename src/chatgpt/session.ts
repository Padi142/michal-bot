import { Database } from "bun:sqlite";
import { open, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { PermanentError } from "../errors";

const ISSUER = "https://auth.openai.com";
export const API_URL = "https://api.openai.com/v1";

/** Access tokens last an hour. */
const REFRESH_BEFORE_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

export const SIGN_IN_HINT = "Run `bun dist/chatgpt.js login` in the bot's container to sign in.";
const SIGNED_OUT = `You are not signed in to ChatGPT, or the sign-in has expired or was revoked. ${SIGN_IN_HINT}`;

const savedSession = z.object({
    /** Tells OpenAI which machine this is. Never changes, not even when signing in again. */
    hostId: z.string(),
    /** Whether the owner allowed scheduled runs to use the plan. */
    allowBackground: z.boolean(),
    account: z.object({
        /** Issued when the owner first signs in, and reused for later sign-ins to the same account. */
        clientId: z.string(),
        subject: z.string(),
        /** Missing after signing out. */
        tokens: z.object({
            accessToken: z.string(),
            refreshToken: z.string(),
            expiresAt: z.number(),
        }).optional(),
    }).optional(),
});

type SavedSession = z.infer<typeof savedSession>;

const tokenResponse = z.object({
    access_token: z.string(),
    refresh_token: z.string().optional(),
    id_token: z.string().optional(),
    expires_in: z.number(),
    scope: z.string().optional(),
});

/** OAuth puts the code in `error`; OpenAI's own errors nest it. */
const errorResponse = z.object({
    error: z.union([z.string(), z.object({ code: z.string() }).transform(({ code }) => code)]),
});

/** The refresh token is gone for good, according to OpenAI's "Errors and recovery" page. */
const DEAD_TOKEN_CODES = new Set([
    "invalid_grant",
    "invalid_refresh_token",
    "token_expired",
    "refresh_token_expired",
    "refresh_token_invalidated",
    "refresh_token_reused",
]);

class OAuthError extends Error {
    constructor(readonly code: string) {
        super(`OpenAI refused the sign-in request (${code}).`);
    }
}

/** Turns a token response into what is saved. A refresh may leave out the refresh token if it didn't change. */
export function toTokens(
    { access_token, refresh_token, expires_in }: z.infer<typeof tokenResponse>,
    previousRefreshToken?: string,
) {
    const refreshToken = refresh_token ?? previousRefreshToken;
    if (!refreshToken) {
        throw new Error("OpenAI sent no refresh token.");
    }
    return { accessToken: access_token, refreshToken, expiresAt: Date.now() + expires_in * 1_000 };
}

const isFresh = ({ expiresAt }: { expiresAt: number }) => expiresAt - Date.now() > REFRESH_BEFORE_MS;

/**
 * Lets one request or process at a time change the session, because a refresh token only works once.
 * SQLite is used for nothing but its file lock, which the system releases even if the process is killed.
 */
async function withLock<T>(path: string, run: () => Promise<T>): Promise<T> {
    let lock;
    try {
        lock = new Database(`${path}.lock`);
    } catch {
        throw new Error(`Can't write to ${dirname(path)}. Create it, mount a volume there, or set CHATGPT_AUTH_FILE.`);
    }
    try {
        for (;;) {
            try {
                lock.run("BEGIN EXCLUSIVE");
                break;
            } catch (error) {
                if (!(error instanceof Error && "code" in error && error.code === "SQLITE_BUSY")) {
                    throw error;
                }
                await Bun.sleep(50);
            }
        }
        return await run();
    } finally {
        lock.close();
    }
}

async function read(path: string): Promise<SavedSession | undefined> {
    const file = Bun.file(path);
    if (!await file.exists()) {
        return undefined;
    }
    try {
        return savedSession.parse(await file.json());
    } catch {
        // The original error could quote a token.
        throw new Error(`The ChatGPT sign-in file is damaged. Delete ${path}. ${SIGN_IN_HINT}`);
    }
}

/** Replaces the file in one step, so a crash leaves either the old session or the new one. */
async function write(path: string, session: SavedSession) {
    const temporary = await open(`${path}.tmp`, "w", 0o600);
    try {
        await temporary.writeFile(JSON.stringify(session, null, 4));
        await temporary.sync();
    } finally {
        await temporary.close();
    }
    await rename(`${path}.tmp`, path);

    const directory = await open(dirname(path));
    try {
        await directory.sync();
    } finally {
        await directory.close();
    }
}

export type ChatGptSession = ReturnType<typeof createChatGptSession>;

/** The owner's ChatGPT sign-in. Tokens stay in one local file and never go into logs, errors or the database. */
export function createChatGptSession(path: string, issuer = ISSUER) {
    /** A refreshed session that could not be saved. By then the file's own refresh token is used up. */
    let unsaved: { replaces: string; session: SavedSession } | undefined;

    async function load() {
        const saved = await read(path);
        // A new sign-in or a sign-out in the meantime wins.
        return unsaved && saved?.account?.tokens?.refreshToken === unsaved.replaces ? unsaved.session : saved;
    }

    async function save(session: SavedSession) {
        await write(path, session);
        unsaved = undefined;
    }

    /** Changes the session. A first call creates the file with this machine's ID. */
    const update = (change: (session: SavedSession) => SavedSession | Promise<SavedSession>) =>
        withLock(path, async () => {
            const session = await change(await load() ?? {
                hostId: `urn:uuid:${crypto.randomUUID()}`,
                allowBackground: false,
            });
            await save(session);
            return session;
        });

    async function requestTokens(parameters: Record<string, string>) {
        const response = await fetch(`${issuer}/api/accounts/oauth/token`, {
            method: "POST",
            body: new URLSearchParams({ ...parameters, resource: API_URL }),
            redirect: "error",
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const body: unknown = await response.json().catch(() => undefined);
        if (!response.ok) {
            throw new OAuthError(errorResponse.safeParse(body).data?.error ?? `status ${response.status}`);
        }
        return tokenResponse.parse(body);
    }

    async function refresh(): Promise<string> {
        // Another request or process may have refreshed while this one waited for the lock.
        const session = await load();
        const { account } = session ?? {};
        if (!session || !account?.tokens) {
            throw new PermanentError(SIGNED_OUT);
        }
        const { tokens, ...registration } = account;
        if (isFresh(tokens) && !unsaved) {
            return tokens.accessToken;
        }

        // Saves what an earlier refresh couldn't, and proves that saving works before the refresh token is used up.
        try {
            await save(session);
        } catch (error) {
            if (!isFresh(tokens)) {
                throw error;
            }
            console.error("Still can't save the ChatGPT sign-in:", error);
        }
        if (isFresh(tokens)) {
            return tokens.accessToken;
        }

        let response;
        try {
            response = await requestTokens({
                grant_type: "refresh_token",
                client_id: account.clientId,
                refresh_token: tokens.refreshToken,
            });
        } catch (error) {
            if (error instanceof OAuthError && DEAD_TOKEN_CODES.has(error.code)) {
                // Without the tokens, later calls fail right away instead of asking OpenAI again.
                await save({ ...session, account: registration });
                throw new PermanentError(SIGNED_OUT);
            }
            const reason = error instanceof Error ? error.message : String(error);
            throw new Error(`Could not renew the ChatGPT sign-in: ${reason} If this keeps happening: ${SIGN_IN_HINT}`);
        }

        const renewed = toTokens(response, tokens.refreshToken);
        const next = { ...session, account: { ...registration, tokens: renewed } };
        try {
            await save(next);
        } catch (error) {
            console.error("Could not save the renewed ChatGPT sign-in, so it is only in memory for now:", error);
            unsaved = { replaces: tokens.refreshToken, session: next };
        }
        return renewed.accessToken;
    }

    /** Returns a valid access token, or throws an error that tells the owner what to do. */
    async function getAccessToken(): Promise<string> {
        const tokens = (await load())?.account?.tokens;
        if (!tokens) {
            throw new PermanentError(SIGNED_OUT);
        }
        return isFresh(tokens) && !unsaved ? tokens.accessToken : withLock(path, refresh);
    }

    /** Makes the next request renew the access token, for when OpenAI rejects it before it expires. */
    const expireAccessToken = () => update(({ account, ...session }) => ({
        ...session,
        account: account && { ...account, tokens: account.tokens && { ...account.tokens, expiresAt: 0 } },
    }));

    async function revoke(clientId: string, refreshToken: string): Promise<boolean> {
        for (const delay of [0, 1_000, 3_000]) {
            await Bun.sleep(delay);
            const response = await fetch(`${issuer}/api/accounts/oauth/revoke`, {
                method: "POST",
                body: new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token", client_id: clientId }),
                redirect: "error",
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            }).catch(() => undefined);
            if (response && response.status < 500) {
                return response.ok;
            }
        }
        return false;
    }

    /** Forgets the tokens and the consent. Returns whether OpenAI confirmed that the tokens no longer work. */
    async function signOut(): Promise<boolean> {
        let revoked = true;
        await update(async ({ account, ...session }) => {
            if (account?.tokens) {
                revoked = await revoke(account.clientId, account.tokens.refreshToken);
            }
            return {
                ...session,
                allowBackground: false,
                account: account && { clientId: account.clientId, subject: account.subject },
            };
        });
        return revoked;
    }

    const allowsBackground = async () => (await load())?.allowBackground ?? false;

    return { issuer, update, requestTokens, getAccessToken, expireAccessToken, allowsBackground, signOut };
}

export const chatGptSession = createChatGptSession(Bun.env.CHATGPT_AUTH_FILE || "data/chatgpt.json");
