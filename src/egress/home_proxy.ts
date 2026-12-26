/**
 * The owner's home connection for sandboxed MCP servers, which some sites block in data centers.
 *
 * Runs on the Pi next to Michal (see docker/home-egress), reachable only through a Cloudflare Tunnel that an
 * Access service token guards. It's an HTTP CONNECT proxy whose credentials carry a signed allowlist
 * (src/egress/grants.ts): it connects to public web servers on ports 80 and 443 whose names the grant covers.
 * Names are resolved here and the checked address is the one dialled, so DNS can't answer differently later.
 *
 * Env: HOME_EGRESS_SECRET (shared with the bot), PORT (default 1080), DAILY_BYTES (default 2 GiB).
 */
import { lookup } from "node:dns/promises";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { isPublicAddress } from "../browser/egress";
import { hasExpired, isGranted, verifyGrant, type EgressGrant } from "./grants";

const ALLOWED_PORTS = new Set([80, 443]);
const DIAL_TIMEOUT_MS = 10_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_CONNECTIONS = 256;
const MAX_HANDSHAKE_BYTES = 8_192;

const RESPONSES = {
    ok: "HTTP/1.1 200 Connection Established\r\n\r\n",
    // Browsers only send credentials after this challenge, then on a new connection.
    authenticate: "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"michal\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    forbidden: "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    badGateway: "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    badRequest: "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
} as const;

interface ConnectRequest {
    host: string;
    port: number;
    /** Basic credentials from Proxy-Authorization. */
    credentials?: { username: string; password: string };
    /** Bytes after the headers, which belong to the tunnel. */
    rest: Buffer;
}

/** Reads `CONNECT host:port HTTP/1.x` and its headers. Returns undefined while bytes are missing and throws on anything else. */
export function parseConnect(data: Buffer): ConnectRequest | undefined {
    const end = data.indexOf("\r\n\r\n");
    if (end === -1) {
        return undefined;
    }
    const [requestLine = "", ...headers] = data.subarray(0, end).toString("latin1").split("\r\n");
    const target = requestLine.match(/^CONNECT (\[[^\]]+\]|[^\s:/]+):(\d{1,5}) HTTP\/1\.[01]$/);
    if (!target) {
        throw new Error("Only CONNECT is supported.");
    }
    const authorization = headers
        .map((header) => header.match(/^proxy-authorization:\s*basic\s+(\S+)\s*$/i)?.[1])
        .find((value) => value !== undefined);
    const decoded = authorization ? Buffer.from(authorization, "base64").toString() : undefined;
    const colon = decoded?.indexOf(":") ?? -1;
    return {
        host: target[1]!.replace(/^\[|\]$/g, ""),
        port: Number(target[2]),
        credentials: decoded && colon > 0 ? { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) } : undefined,
        rest: data.subarray(end + 4),
    };
}

export interface HomeProxyOptions {
    secret: string;
    port?: number;
    /** Total for all grants, in both directions. It starts again at midnight UTC. */
    dailyBytes?: number;
    log?: (message: string, details?: Record<string, unknown>) => void;
    /** Both are only replaced in tests. */
    resolve?: (host: string) => Promise<string[]>;
    dial?: (address: string, port: number) => Socket;
}

const resolveAll = async (host: string) => (await lookup(host, { all: true })).map(({ address }) => address);

/** Starts the proxy. It listens on every interface, because the tunnel connects from another container. */
export async function startHomeProxy({
    secret,
    port = 1080,
    dailyBytes = 2 * 1024 ** 3,
    log = (message, details) => console.log(JSON.stringify({ ts: new Date().toISOString(), message, ...details })),
    resolve = resolveAll,
    dial = (address, targetPort) => connect({ host: address, port: targetPort }),
}: HomeProxyOptions) {
    const sockets = new Set<Socket>();
    let day = "";
    let bytesToday = 0;

    function count(chunk: Buffer) {
        const today = new Date().toISOString().slice(0, 10);
        if (today !== day) {
            day = today;
            bytesToday = 0;
        }
        bytesToday += chunk.length;
    }

    function track(socket: Socket) {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        // Whatever fails, the other side is closed through the "close" handlers.
        socket.on("error", () => socket.destroy());
    }

    async function dialFirst(addresses: string[], targetPort: number): Promise<Socket | undefined> {
        for (const address of addresses) {
            const upstream = dial(address, targetPort);
            track(upstream);
            const connected = await new Promise<boolean>((done) => {
                const timer = setTimeout(() => upstream.destroy(), DIAL_TIMEOUT_MS);
                upstream.once("connect", () => {
                    clearTimeout(timer);
                    done(true);
                });
                upstream.once("close", () => {
                    clearTimeout(timer);
                    done(false);
                });
            });
            if (connected) {
                return upstream;
            }
        }
        return undefined;
    }

    async function open(client: Socket, { host, port: targetPort, rest }: ConnectRequest, grant: EgressGrant) {
        const refuse = (reason: string) => {
            log("refused", { server: grant.server, host, port: targetPort, reason });
            client.end(RESPONSES.forbidden);
        };
        if (!ALLOWED_PORTS.has(targetPort)) {
            return refuse("port");
        }
        if (hasExpired(grant)) {
            return refuse("grant expired");
        }
        if (!isGranted(grant, host)) {
            return refuse("not in the grant");
        }
        if (bytesToday > dailyBytes) {
            return refuse("daily budget used up");
        }
        const addresses = await resolve(host).catch(() => []);
        // One private address among public ones is a sign of DNS rebinding.
        if (addresses.length === 0 || !addresses.every(isPublicAddress)) {
            return refuse("not a public address");
        }
        const upstream = await dialFirst(addresses, targetPort);
        if (!upstream) {
            client.end(RESPONSES.badGateway);
            return;
        }
        if (client.destroyed) {
            upstream.destroy();
            return;
        }
        log("open", { server: grant.server, host, port: targetPort });
        client.on("close", () => upstream.destroy());
        upstream.on("close", () => client.destroy());
        client.on("data", count);
        upstream.on("data", count);
        client.write(RESPONSES.ok);
        upstream.write(rest);
        client.pipe(upstream);
        upstream.pipe(client);
        client.resume();
    }

    const server = createServer((client) => {
        track(client);
        if (sockets.size > MAX_CONNECTIONS) {
            client.destroy();
            return;
        }
        client.setTimeout(HANDSHAKE_TIMEOUT_MS, () => client.destroy());
        let data = Buffer.alloc(0);
        const onData = (chunk: Buffer) => {
            data = Buffer.concat([data, chunk]);
            let request: ConnectRequest | undefined;
            try {
                if (data.length > MAX_HANDSHAKE_BYTES) {
                    throw new Error("The request is too long.");
                }
                request = parseConnect(data);
            } catch {
                client.end(RESPONSES.badRequest);
                return;
            }
            if (!request) {
                return;
            }
            client.off("data", onData);
            client.pause();
            client.setTimeout(0);
            const grant = request.credentials && verifyGrant(secret, request.credentials.username, request.credentials.password);
            if (!grant) {
                if (request.credentials) {
                    log("refused", { host: request.host, reason: "credentials not signed by the bot" });
                }
                client.end(RESPONSES.authenticate);
                return;
            }
            void open(client, request, grant).catch(() => client.destroy());
        };
        client.on("data", onData);
    });

    await new Promise<void>((done, fail) => {
        server.once("error", fail);
        server.listen(port, "0.0.0.0", done);
    });
    const stats = setInterval(() => log("stats", { bytesToday, connections: sockets.size }), 15 * 60_000);
    stats.unref();

    return {
        port: (server.address() as AddressInfo).port,
        close() {
            clearInterval(stats);
            server.close();
            for (const socket of sockets) {
                socket.destroy();
            }
        },
    };
}

if (import.meta.main) {
    const secret = Bun.env.HOME_EGRESS_SECRET?.trim();
    if (!secret || secret.length < 32) {
        console.error("HOME_EGRESS_SECRET must be set to at least 32 characters. Create it with: openssl rand -base64 32");
        process.exit(1);
    }
    const { port } = await startHomeProxy({
        secret,
        port: Number(Bun.env.PORT ?? 1080),
        dailyBytes: Number(Bun.env.DAILY_BYTES ?? 2 * 1024 ** 3),
    });
    console.log(JSON.stringify({ ts: new Date().toISOString(), message: "listening", port }));
}
