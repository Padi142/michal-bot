import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** Telegram's clock and this one may differ a little. */
const CLOCK_SKEW_MS = 60_000;

const user = z.object({ id: z.number() });

/**
 * Checks what Telegram passes to a Mini App when it is opened, as described in
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 *
 * Returns its hash, which identifies this opening, or undefined if Telegram didn't sign it with our token,
 * someone else opened the app, or it was opened before `notBefore`.
 */
export function verifyInitData(
    initData: string,
    { botToken, ownerId, notBefore, now }: { botToken: string; ownerId: string; notBefore: Date; now: Date },
): string | undefined {
    const fields = [...new URLSearchParams(initData)];
    const values = new Map(fields);
    const hash = values.get("hash") ?? "";
    // With a field given twice, the check and the code after it could read different ones.
    if (values.size !== fields.length || !/^[0-9a-f]{64}$/.test(hash)) {
        return undefined;
    }

    const signed = fields.filter(([name]) => name !== "hash").map(([name, value]) => `${name}=${value}`).sort().join("\n");
    const key = createHmac("sha256", "WebAppData").update(botToken).digest();
    if (!timingSafeEqual(createHmac("sha256", key).update(signed).digest(), Buffer.from(hash, "hex"))) {
        return undefined;
    }

    const openedAt = Number(values.get("auth_date")) * 1_000;
    const isFresh = openedAt >= notBefore.getTime() - CLOCK_SKEW_MS && openedAt <= now.getTime() + CLOCK_SKEW_MS;
    let owner: unknown;
    try {
        owner = JSON.parse(values.get("user") ?? "");
    } catch {
        return undefined;
    }
    const parsed = user.safeParse(owner);
    return isFresh && parsed.success && String(parsed.data.id) === ownerId ? hash : undefined;
}
