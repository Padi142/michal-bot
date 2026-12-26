import { and, asc, eq, ne } from "drizzle-orm";
import type { Database } from "../db/client";
import { savedSecrets } from "../db/schema";

const encoder = new TextEncoder();

/** What a saved value may be used for, and nothing else. */
export interface SecretScope {
    /** `profile` is the main browser's cookies and tabs, which `/browser` manages instead of `/secrets`. */
    kind: "browser" | "api" | "mcp" | "profile";
    /** Such as https://example.com. */
    origin: string;
    /** Which fields or header the values belong to. */
    target: string;
}

/** One key for each server, of which an address can have several. */
export const mcpScope = ({ origin, pathname }: URL, header: string): SecretScope =>
    ({ kind: "mcp", origin, target: `${header.toLowerCase()} ${pathname}` });

/** Reads the deployment's own key: 32 random bytes in Base64. Never quotes it in an error. */
export function parseSecretsKey(text: string | undefined): Uint8Array<ArrayBuffer> | undefined {
    if (!text?.trim()) {
        return undefined;
    }
    const key = new Uint8Array(Buffer.from(text.trim(), "base64"));
    if (key.length !== 32 || Buffer.from(key).toString("base64") !== text.trim()) {
        throw new Error("SECRETS_KEY must be 32 random bytes in Base64. Create one with: openssl rand -base64 32");
    }
    return key;
}

/**
 * Values that the owner chose to keep, encrypted with AES-256-GCM. The scope is authenticated too, so a row
 * that someone moves to another site in the database can't be opened.
 */
export function createSavedSecrets({ database, key, now = () => new Date() }: {
    database: Database;
    key: Uint8Array<ArrayBuffer>;
    now?: () => Date;
}) {
    const imported = crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
    const bind = ({ kind, origin, target }: SecretScope) => encoder.encode(JSON.stringify(["saved secret 1", kind, origin, target]));
    const inScope = ({ kind, origin, target }: SecretScope) =>
        and(eq(savedSecrets.kind, kind), eq(savedSecrets.origin, origin), eq(savedSecrets.target, target));

    /** Replaces what is saved for the same scope. */
    async function save(scope: SecretScope, label: string, values: string[]) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const encrypted = await crypto.subtle.encrypt(
            { name: "AES-GCM", iv, additionalData: bind(scope) }, await imported, encoder.encode(JSON.stringify(values)));
        const changes = { label, sealed: Buffer.concat([iv, new Uint8Array(encrypted)]).toString("base64"), createdAt: now() };
        const { kind, origin, target } = scope;
        await database.insert(savedSecrets).values({ kind, origin, target, ...changes })
            .onConflictDoUpdate({ target: [savedSecrets.kind, savedSecrets.origin, savedSecrets.target], set: changes });
    }

    async function find(scope: SecretScope) {
        const [found] = await database.select({ createdAt: savedSecrets.createdAt }).from(savedSecrets).where(inScope(scope));
        return found;
    }

    /** Returns undefined if nothing is saved, or if it was saved with another key or for another scope. */
    async function open(scope: SecretScope): Promise<string[] | undefined> {
        const [row] = await database.select().from(savedSecrets).where(inScope(scope));
        if (!row) {
            return undefined;
        }
        const data = Buffer.from(row.sealed, "base64");
        try {
            const decrypted = await crypto.subtle.decrypt(
                { name: "AES-GCM", iv: data.subarray(0, 12), additionalData: bind(scope) }, await imported, data.subarray(12));
            return JSON.parse(new TextDecoder().decode(decrypted));
        } catch {
            return undefined;
        }
    }

    const remove = (scope: SecretScope) => database.delete(savedSecrets).where(inScope(scope));

    /** Handles `/secrets` and returns the reply, which never contains a value. */
    async function handleCommand(action?: string, argument?: string): Promise<string> {
        if (action === "revoke" && argument === "all") {
            const { rowsAffected } = await database.delete(savedSecrets).where(ne(savedSecrets.kind, "profile"));
            return `Removed ${rowsAffected} saved secret(s).`;
        }
        if (action === "revoke" && argument && /^\d+$/.test(argument)) {
            const [removed] = await database.delete(savedSecrets)
                .where(and(eq(savedSecrets.id, Number(argument)), ne(savedSecrets.kind, "profile")))
                .returning({ origin: savedSecrets.origin, label: savedSecrets.label });
            return removed
                ? `Removed ${removed.label} for ${removed.origin}. To be safe, also change it there.`
                : `No saved secret has the number ${argument}.`;
        }
        if (action) {
            return "Usage: /secrets, /secrets revoke <number> or /secrets revoke all";
        }
        const rows = await database.select({
            id: savedSecrets.id, origin: savedSecrets.origin, label: savedSecrets.label, createdAt: savedSecrets.createdAt,
        }).from(savedSecrets).where(ne(savedSecrets.kind, "profile")).orderBy(asc(savedSecrets.id));
        return rows.length === 0
            ? "Nothing is saved."
            : [
                ...rows.map(({ id, origin, label, createdAt }) => `${id}. ${origin}\n${label}, saved ${createdAt.toISOString().slice(0, 10)}`),
                "Remove one with /secrets revoke <number>.",
            ].join("\n\n");
    }

    return { save, find, open, remove, handleCommand };
}

export type SavedSecrets = ReturnType<typeof createSavedSecrets>;
