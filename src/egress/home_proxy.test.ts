import { afterEach, describe, expect, test } from "bun:test";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { ANY_SITE, hasExpired, isGranted, normalizeHosts, signGrant, verifyGrant } from "./grants";
import { parseConnect, startHomeProxy } from "./home_proxy";

const SECRET = "test-secret-that-is-long-enough-123456";
const cleanUps: Array<() => unknown> = [];
afterEach(() => cleanUps.splice(0).forEach((cleanUp) => cleanUp()));

describe("grants", () => {
    test("only verify with the secret they were signed with, unchanged", () => {
        const { username, password } = signGrant(SECRET, { server: "alza", hosts: ["alza.cz"] });
        expect(verifyGrant(SECRET, username, password)).toEqual({ server: "alza", hosts: ["alza.cz"] });
        expect(verifyGrant("another-secret-that-is-long-enough-1", username, password)).toBeUndefined();
        const widened = Buffer.from(JSON.stringify({ server: "alza", hosts: ["alza.cz", "bank.cz"] })).toString("base64url");
        expect(verifyGrant(SECRET, widened, password)).toBeUndefined();
    });

    test("cover a domain and its subdomains by name", () => {
        const grant = { server: "alza", hosts: normalizeHosts(["*.alza.cz", "https://Alza.sk/"]) };
        expect(grant.hosts).toEqual(["alza.cz", "alza.sk"]);
        expect(isGranted(grant, "webapi.alza.cz")).toBe(true);
        expect(isGranted(grant, "alza.sk.")).toBe(true);
        expect(isGranted(grant, "evilalza.cz")).toBe(false);
        expect(isGranted(grant, "alza.cz.evil.com")).toBe(false);
        expect(isGranted(grant, "172.64.155.86")).toBe(false);
        expect(() => normalizeHosts(["localhost"])).toThrow("not a domain");
        expect(() => normalizeHosts([ANY_SITE])).toThrow("not a domain");
    });

    test("for any site cover every name, never an address, and can run out", () => {
        const { username, password } = signGrant(SECRET, { server: "browser", hosts: [ANY_SITE], expires: 2_000 });
        const grant = verifyGrant(SECRET, username, password)!;
        expect(grant).toEqual({ server: "browser", hosts: [ANY_SITE], expires: 2_000 });
        expect(isGranted(grant, "www.google.com")).toBe(true);
        expect(isGranted(grant, "142.250.74.4")).toBe(false);
        expect([hasExpired(grant, 1_999), hasExpired(grant, 2_000)]).toEqual([false, true]);
        expect(hasExpired({ server: "alza", hosts: ["alza.cz"] })).toBe(false);
    });
});

test("parses CONNECT with credentials and keeps early bytes", () => {
    const auth = Buffer.from("user:pa:ss").toString("base64");
    const request = parseConnect(Buffer.from(`CONNECT www.alza.cz:443 HTTP/1.1\r\nHost: x\r\nProxy-Authorization: Basic ${auth}\r\n\r\nhello`));
    expect(request).toMatchObject({ host: "www.alza.cz", port: 443, credentials: { username: "user", password: "pa:ss" } });
    expect(request?.rest.toString()).toBe("hello");
    expect(parseConnect(Buffer.from("CONNECT www.alza.cz:443 HTTP/1.1\r\n"))).toBeUndefined();
    expect(() => parseConnect(Buffer.from("GET http://alza.cz/ HTTP/1.1\r\n\r\n"))).toThrow();
});

describe("home proxy", () => {
    /** Starts the proxy with a fake internet: every public name leads to a local echo server. */
    async function setup() {
        const echo = createServer((socket) => socket.pipe(socket));
        await new Promise<void>((done) => echo.listen(0, "127.0.0.1", done));
        const logged: Array<Record<string, unknown>> = [];
        const proxy = await startHomeProxy({
            secret: SECRET,
            port: 0,
            log: (message, details) => logged.push({ message, ...details }),
            resolve: async (host) => host === "rebound.alza.cz" ? ["93.184.216.34", "192.168.1.1"] : ["93.184.216.34"],
            dial: () => connect({ host: "127.0.0.1", port: (echo.address() as AddressInfo).port }),
        });
        cleanUps.push(() => proxy.close(), () => echo.close());
        return { proxy, logged };
    }

    /** Sends one CONNECT and returns the status line, plus what comes back through the tunnel. */
    async function tunnel(port: number, target: string, credentials?: { username: string; password: string }) {
        const socket: Socket = connect({ host: "127.0.0.1", port });
        cleanUps.push(() => socket.destroy());
        const auth = credentials ? `Proxy-Authorization: Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}\r\n` : "";
        socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`);
        let received = "";
        return new Promise<{ status: string; echoed: string }>((done) => {
            socket.on("data", (chunk) => {
                received += chunk.toString();
                if (received.startsWith("HTTP/1.1 200") && received.endsWith("\r\n\r\n")) {
                    socket.write("ping");
                }
                if (received.endsWith("ping") || !received.startsWith("HTTP/1.1 200")) {
                    done({ status: received.split("\r\n")[0]!, echoed: received.split("\r\n\r\n")[1] ?? "" });
                }
            });
            socket.on("close", () => done({ status: received.split("\r\n")[0]!, echoed: "" }));
        });
    }

    test("tunnels to granted hosts and asks for credentials first", async () => {
        const { proxy } = await setup();
        const credentials = signGrant(SECRET, { server: "alza", hosts: ["alza.cz"] });
        expect((await tunnel(proxy.port, "www.alza.cz:443")).status).toBe("HTTP/1.1 407 Proxy Authentication Required");
        expect(await tunnel(proxy.port, "www.alza.cz:443", credentials)).toEqual({ status: "HTTP/1.1 200 Connection Established", echoed: "ping" });
    });

    test("refuses a grant whose time is up", async () => {
        const { proxy, logged } = await setup();
        const expired = signGrant(SECRET, { server: "browser", hosts: [ANY_SITE], expires: Date.now() - 1 });
        expect((await tunnel(proxy.port, "www.alza.cz:443", expired)).status).toBe("HTTP/1.1 403 Forbidden");
        expect(logged.at(-1)).toMatchObject({ reason: "grant expired" });
    });

    test("refuses whatever the grant doesn't cover", async () => {
        const { proxy, logged } = await setup();
        const credentials = signGrant(SECRET, { server: "alza", hosts: ["alza.cz"] });
        const forged = { ...credentials, password: "x".repeat(credentials.password.length) };
        expect((await tunnel(proxy.port, "www.alza.cz:443", forged)).status).toBe("HTTP/1.1 407 Proxy Authentication Required");
        for (const target of ["ipinfo.io:443", "www.alza.cz:22", "93.184.216.34:443", "rebound.alza.cz:443"]) {
            expect((await tunnel(proxy.port, target, credentials)).status).toBe("HTTP/1.1 403 Forbidden");
        }
        expect(logged.filter(({ message }) => message === "refused").map(({ reason }) => reason)).toEqual([
            "credentials not signed by the bot", "not in the grant", "port", "not in the grant", "not a public address",
        ]);
    });
});
