import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { API_URL, toTokens, type ChatGptSession } from "./session";

const APP_NAME = "Michal Bot";
/** Asks OpenAI to register the bot for this account and to issue a client ID of its own. */
const REGISTRATION_CLIENT_ID = "dynamic_agent_client";
const PLAN_SCOPE = "chatgpt.tokens.use.direct";
/** Nothing listens here. The owner copies the address from the browser, which runs on another computer. */
const REDIRECT_URI = "http://127.0.0.1:14550/auth/callback";

const randomValue = () => randomBytes(32).toString("base64url");

/**
 * Starts one sign-in attempt. The owner opens `url` and hands the address they end up at to `finish`,
 * which only saves the session once everything in it has been verified.
 */
export async function startSignIn(session: ChatGptSession, { registerNew = false } = {}) {
    // Saving the machine's ID also shows early on whether the file can be written.
    const { hostId, account } = await session.update((current) => current);
    if (registerNew && account?.tokens) {
        throw new Error("Sign out of the current account first.");
    }
    const known = registerNew ? undefined : account;

    const [state, nonce, verifier] = [randomValue(), randomValue(), randomValue()];
    const url = `${session.issuer}/api/accounts/authorize?${new URLSearchParams({
        client_id: known?.clientId ?? REGISTRATION_CLIENT_ID,
        // Tokens renew themselves, so signing in again means changing something, such as an earlier refusal.
        ...(known ? { prompt: "consent" } : { agent_name_hint: APP_NAME }),
        ext_agent_host_id: hostId,
        response_type: "code",
        redirect_uri: REDIRECT_URI,
        scope: `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`,
        resource: API_URL,
        state,
        nonce,
        code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    })}`;

    async function finish(callbackUrl: string, allowBackground: boolean): Promise<{ email: unknown }> {
        const address = URL.parse(callbackUrl.trim());
        const callback = address?.searchParams;
        if (!callback?.has("state") || `${address?.origin}${address?.pathname}` !== REDIRECT_URI) {
            throw new Error(`That is not the right address. It starts with ${REDIRECT_URI}?`);
        }
        const issuer = callback.get("iss") ?? session.issuer;
        if (callback.get("state") !== state || issuer !== session.issuer) {
            throw new Error("That address belongs to a different sign-in attempt.");
        }
        const error = callback.get("error");
        if (error) {
            throw new Error(error === "access_denied" ? "Access was declined." : `OpenAI reported: ${error}`);
        }

        const issuedId = callback.get("client_id");
        const clientId = known?.clientId ?? issuedId;
        const code = callback.get("code");
        if (!code || !clientId || clientId === REGISTRATION_CLIENT_ID || (issuedId && issuedId !== clientId)) {
            throw new Error("OpenAI's answer is incomplete or belongs to a different registration.");
        }

        const response = await session.requestTokens({
            grant_type: "authorization_code",
            client_id: clientId,
            code,
            code_verifier: verifier,
            redirect_uri: REDIRECT_URI,
        });
        const { payload } = await jwtVerify(
            response.id_token ?? "",
            createRemoteJWKSet(new URL(`${session.issuer}/.well-known/jwks.json`)),
            {
                issuer: session.issuer,
                audience: clientId,
                algorithms: ["RS256"],
                requiredClaims: ["exp", "iat", "sub"],
                clockTolerance: 5,
            },
        );
        const { sub: subject, email } = payload;
        if (!subject || payload.nonce !== nonce) {
            throw new Error("The ID token belongs to a different sign-in attempt.");
        }
        if (known && known.subject !== subject) {
            throw new Error("That is a different ChatGPT account. To switch, run logout and then login --new.");
        }
        if (!response.scope?.split(" ").includes(PLAN_SCOPE)) {
            throw new Error("OpenAI did not grant the use of your ChatGPT plan. Run login again and allow it.");
        }

        const tokens = toTokens(response);
        await session.update((current) => ({
            ...current,
            allowBackground,
            account: { clientId, subject, tokens },
        }));
        return { email };
    }

    return { url, finish };
}
