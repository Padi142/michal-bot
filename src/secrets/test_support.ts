import { createHmac } from "node:crypto";
import { createSecretRequests, type FormReply, type SecretRequests } from "./requests";

export const BOT_TOKEN = "1:dummy-token";
export const OWNER_ID = "42";

/** Signs what Telegram would pass to the form. */
export function signInitData({ token = BOT_TOKEN, user = OWNER_ID, at = new Date(), extra = {} }: {
    token?: string; user?: string; at?: Date; extra?: Record<string, string>;
} = {}): string {
    const fields = {
        auth_date: String(Math.floor(at.getTime() / 1_000)),
        query_id: crypto.randomUUID(),
        user: `{"id":${user},"first_name":"Owner"}`,
        signature: "for-third-parties",
        ...extra,
    };
    const text = Object.entries(fields).map(([name, value]) => `${name}=${value}`).sort().join("\n");
    const key = createHmac("sha256", "WebAppData").update(token).digest();
    return new URLSearchParams({ ...fields, hash: createHmac("sha256", key).update(text).digest("hex") }).toString();
}

export const createTestRequests = (options: Partial<Parameters<typeof createSecretRequests>[0]> = {}) =>
    createSecretRequests({ botToken: BOT_TOKEN, ownerId: OWNER_ID, ...options });

/** Plays the owner: opens the form for a prepared call and sends it. */
export async function enter(requests: SecretRequests, toolCallId: string, values: string[], options: { save?: boolean; useSaved?: boolean } = {}): Promise<FormReply> {
    const id = requests.start(`approval-${toolCallId}`, toolCallId);
    const initData = signInitData();
    const form = await requests.open(id, initData);
    return form.status === "form" ? requests.submit(id, initData, { nonce: form.nonce, values, ...options }) : form;
}
