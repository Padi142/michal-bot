import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

/** What one sandboxed MCP server may reach through the owner's home connection. */
export interface EgressGrant {
    /** The server's name, for the proxy's log. */
    server: string;
    /** Domains, each with its subdomains, or ANY_SITE. */
    hosts: string[];
    /** Milliseconds since the epoch. Later, the proxy refuses the grant. For grants that leave the bot's own machines. */
    expires?: number;
}

/**
 * Covers every public site. Only for a bot's own tools, such as its browser, and then with `expires`.
 * `normalizeHosts` never returns it, so a model can't ask for it.
 */
export const ANY_SITE = "*";

const HOST = /^(?=.{1,253}$)(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63}$/;

/** Reads domains as the model or the owner wrote them: `*.alza.cz`, `https://www.alza.cz/` or `alza.cz`. Throws on anything else. */
export function normalizeHosts(hosts: string[]): string[] {
    const normalized = hosts.map((raw) => {
        const host = raw.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/:].*$/, "").replace(/^\*\./, "").replace(/\.$/, "");
        if (!HOST.test(host)) {
            throw new Error(`"${raw.slice(0, 100)}" is not a domain, such as alza.cz.`);
        }
        return host;
    });
    return [...new Set(normalized)].sort();
}

/** Whether a grant's time is up. */
export const hasExpired = ({ expires }: EgressGrant, now = Date.now()) => expires !== undefined && now >= expires;

/** Whether a grant covers a host. Only names count: an address could belong to anything. */
export const isGranted = ({ hosts }: EgressGrant, host: string) => {
    const name = host.toLowerCase().replace(/\.$/, "");
    return !isIP(name) && hosts.some((allowed) => allowed === ANY_SITE || name === allowed || name.endsWith(`.${allowed}`));
};

const sign = (secret: string, username: string) =>
    createHmac("sha256", secret).update(`michal-egress:v1:${username}`).digest("base64url");

/**
 * Proxy credentials that carry their own allowlist. The bot signs them with the secret it shares with the home
 * proxy. A sandbox gets only its own credentials and never the secret, so it can't widen its list.
 */
export function signGrant(secret: string, grant: EgressGrant): { username: string; password: string } {
    const username = Buffer.from(JSON.stringify({ server: grant.server, hosts: grant.hosts, expires: grant.expires })).toString("base64url");
    return { username, password: sign(secret, username) };
}

/** The grant in a pair of credentials, if the bot signed them. */
export function verifyGrant(secret: string, username: string, password: string): EgressGrant | undefined {
    const expected = Buffer.from(sign(secret, username));
    const given = Buffer.from(password);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
        return undefined;
    }
    try {
        const { server, hosts, expires } = JSON.parse(Buffer.from(username, "base64url").toString());
        return typeof server === "string" && Array.isArray(hosts) && hosts.every((host) => typeof host === "string")
            && (expires === undefined || typeof expires === "number")
            ? { server, hosts, ...(expires !== undefined && { expires }) }
            : undefined;
    } catch {
        return undefined;
    }
}
