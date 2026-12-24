const encoder = new TextEncoder();

/**
 * Encrypts values for the database, so that a leak of the database alone doesn't give anyone access to
 * the owner's other accounts. The key comes from the bot token, which is never stored there.
 */
export function createVault<T>(botToken: string) {
    let key: Promise<CryptoKey> | undefined;

    async function deriveKey() {
        const secret = await crypto.subtle.importKey("raw", encoder.encode(botToken), "HKDF", false, ["deriveKey"]);
        return crypto.subtle.deriveKey(
            { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encoder.encode("mcp server secrets") },
            secret,
            { name: "AES-GCM", length: 256 },
            false,
            ["encrypt", "decrypt"],
        );
    }

    async function seal(value: T): Promise<string> {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const data = encoder.encode(JSON.stringify(value));
        const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await (key ??= deriveKey()), data);
        return Buffer.concat([iv, new Uint8Array(encrypted)]).toString("base64");
    }

    /** Returns undefined if the value was sealed with another key, so if the bot token has changed since. */
    async function open(sealed: string): Promise<T | undefined> {
        const data = Buffer.from(sealed, "base64");
        try {
            const decrypted = await crypto.subtle.decrypt(
                { name: "AES-GCM", iv: data.subarray(0, 12) },
                await (key ??= deriveKey()),
                data.subarray(12),
            );
            return JSON.parse(new TextDecoder().decode(decrypted));
        } catch {
            return undefined;
        }
    }

    return { seal, open };
}
