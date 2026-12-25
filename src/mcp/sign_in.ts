import {
    auth,
    OAuthError,
    type FetchLike,
    type OAuthClientProvider,
    type OAuthDiscoveryState,
    type StoredOAuthClientInformation,
    type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { guardFetch, McpError } from "./connection";

export const SIGN_IN_EXPIRY_MS = 30 * 60 * 1_000;
const STEP_TIMEOUT_MS = 30_000;
const CALLBACK_PATH = "/mcp/callback";
/** Its own port, because the Pi relay's must never be public. */
const CALLBACK_PORT = 3_001;

/** What a server said about signing in when it turned a request down. */
interface SignInRequest {
    serverUrl: string;
    resourceMetadataUrl?: string;
    scope?: string;
}

/** A sign-in to one server with OAuth: asked for, waiting for the owner, or done. */
export interface SignIn extends SignInRequest {
    /** Where the owner's browser goes afterwards. */
    redirectUrl?: string;
    discovery?: OAuthDiscoveryState;
    client?: StoredOAuthClientInformation;
    /** Set while the owner has a link to sign in with. */
    pending?: { state: string; codeVerifier: string; expiresAt: number };
    /** Missing until the owner has signed in, and again once the server no longer accepts them. */
    tokens?: StoredOAuthTokens;
}

/** Only the owner can solve this one, by signing in. */
export class SignInRequired extends McpError {
    constructor(readonly request: SignInRequest) {
        super(`${new URL(request.serverUrl).host} needs the owner to sign in.`);
    }
}

/** The library's view of a sign-in. It writes what it learns into `signIn`. */
function createProvider(signIn: SignIn, sendToBrowser: (link: URL) => void): OAuthClientProvider {
    return {
        redirectUrl: signIn.redirectUrl,
        clientMetadata: {
            client_name: "Personal assistant",
            redirect_uris: signIn.redirectUrl ? [signIn.redirectUrl] : [],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
        },
        // The default logs to the console, including texts from the server.
        sdkLogger: {},
        discoveryState: () => signIn.discovery,
        saveDiscoveryState(discovery) {
            signIn.discovery = discovery;
        },
        clientInformation: () => signIn.client,
        saveClientInformation(client) {
            signIn.client = client;
        },
        tokens: () => signIn.tokens,
        saveTokens(tokens) {
            signIn.tokens = tokens;
        },
        state: () => signIn.pending?.state ?? "",
        codeVerifier: () => signIn.pending?.codeVerifier ?? "",
        saveCodeVerifier(codeVerifier) {
            if (signIn.pending) {
                signIn.pending.codeVerifier = codeVerifier;
            }
        },
        redirectToAuthorization: sendToBrowser,
        // The library would go on to register again and ask for a new sign-in, which is up to the owner.
        invalidateCredentials() {
            throw new SignInRequired(signIn);
        },
    };
}

async function authorize(
    signIn: SignIn,
    fetch: FetchLike,
    sendToBrowser: (link: URL) => void,
    answer?: { authorizationCode: string; iss?: string },
) {
    await auth(createProvider(signIn, sendToBrowser), {
        serverUrl: signIn.serverUrl,
        resourceMetadataUrl: signIn.resourceMetadataUrl ? new URL(signIn.resourceMetadataUrl) : undefined,
        scope: signIn.scope,
        fetchFn: guardFetch(new URL(signIn.serverUrl), fetch, AbortSignal.timeout(STEP_TIMEOUT_MS)),
        ...answer,
    });
}

/** Prepares a sign-in from scratch and returns the link for the owner. */
export async function startSignIn(
    { serverUrl, resourceMetadataUrl, scope }: SignInRequest,
    { redirectUrl, fetch, now }: { redirectUrl: string; fetch: FetchLike; now: Date },
): Promise<{ signIn: SignIn; link: URL }> {
    const { host } = new URL(serverUrl);
    const state = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const signIn: SignIn = {
        serverUrl,
        resourceMetadataUrl,
        scope,
        redirectUrl,
        pending: { state, codeVerifier: "", expiresAt: now.getTime() + SIGN_IN_EXPIRY_MS },
    };

    let link: URL | undefined;
    try {
        await authorize(signIn, fetch, (url) => {
            link = url;
        });
    } catch (error) {
        // Bun reports a failed connection as a TypeError.
        if (error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError")) {
            throw new McpError(`${host} needs a sign-in, but its sign-in service can't be reached. Try again later.`);
        }
    }
    if (!link || !["https:", "http:"].includes(link.protocol)) {
        throw new McpError(
            `${host} needs a sign-in, but doesn't let this assistant start one by itself. `
            + `Ask the owner to create an API token (also called an API key or personal access token) in that service's settings `
            + `and to send it here. Then add the same link again, with that token.`,
        );
    }
    return { signIn, link };
}

/** Trades the answer that the owner's browser brought back for tokens. */
export async function completeSignIn(signIn: SignIn, answer: URLSearchParams, fetch: FetchLike): Promise<SignIn> {
    const code = answer.get("code");
    if (!code) {
        throw new McpError("The sign-in was cancelled or refused.");
    }
    const completed = structuredClone(signIn);
    try {
        await authorize(completed, fetch, () => {}, { authorizationCode: code, iss: answer.get("iss") ?? undefined });
    } catch {
        throw new McpError("The service didn't accept the sign-in.");
    }
    return { ...completed, pending: undefined };
}

/** Gets new tokens. The result has none if the service no longer accepts this sign-in. */
export async function renewSignIn(signIn: SignIn, fetch: FetchLike): Promise<SignIn> {
    const ended = { ...signIn, tokens: undefined };
    if (!signIn.tokens?.refresh_token) {
        return ended;
    }
    const tryLater = new McpError(`The sign-in to ${new URL(signIn.serverUrl).host} can't be renewed right now. Try again later.`);
    const renewed = structuredClone(signIn);
    try {
        // The library asks for a new sign-in when the service has a problem. The old one may still be fine.
        await authorize(renewed, fetch, () => {
            throw tryLater;
        });
        return renewed;
    } catch (error) {
        if (error instanceof SignInRequired || error instanceof OAuthError) {
            return ended;
        }
        throw tryLater;
    }
}

/** The bot's public address, or undefined if it has none. */
export function loadPublicUrl({ PUBLIC_URL }: Record<string, string | undefined>): URL | undefined {
    if (!PUBLIC_URL?.trim()) {
        return undefined;
    }
    const url = URL.parse(PUBLIC_URL.trim());
    if (url?.protocol !== "https:" || url.pathname !== "/") {
        throw new Error("PUBLIC_URL must be an https address without a path, such as https://assistant.example.com.");
    }
    return url;
}

/** Without a public address, the browser ends up at one that doesn't load, and the owner pastes it into the chat. */
export const getRedirectUrl = (publicUrl: URL | undefined) =>
    new URL(CALLBACK_PATH, publicUrl ?? "http://127.0.0.1:33418").href;

/** Finds the address of the page after a sign-in in a message. It contains a one-time code for the owner's account. */
export function parsePastedAnswer(text: string | undefined): URLSearchParams | undefined {
    const query = text?.split(`${CALLBACK_PATH}?`)[1]?.match(/^\S+/)?.[0];
    return query ? new URLSearchParams(query) : undefined;
}

/** Receives the owner's browser after a sign-in. It is open to the internet, so `otherRoutes` must check who is asking. */
export function serveCallback(
    finish: (answer: URLSearchParams) => Promise<"connected" | "failed" | "unknown">,
    port = CALLBACK_PORT,
    otherRoutes: Record<string, Record<string, (request: Request) => Response | Promise<Response>>> = {},
) {
    const respond = (text: string, status = 200) => new Response(text, {
        status,
        headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
    });
    return Bun.serve({
        hostname: "0.0.0.0",
        port,
        // Long enough for the slowest sign-in, in seconds.
        idleTimeout: 120,
        development: false,
        maxRequestBodySize: 128 * 1_024,
        routes: {
            ...otherRoutes,
            [CALLBACK_PATH]: {
                GET: async (request) => {
                    switch (await finish(new URL(request.url).searchParams)) {
                        case "connected":
                            return respond("Connected. You can close this page and go back to Telegram.");
                        case "failed":
                            return respond("That didn't work. There are details in Telegram.", 502);
                        case "unknown":
                            return respond("This sign-in link is no longer valid. Ask for a new one in Telegram.", 400);
                    }
                },
            },
        },
        fetch: () => respond("Not found", 404),
        error: () => respond("Something went wrong", 500),
    });
}
