import { afterEach, describe, expect, test } from "bun:test";
import { connect, createServer, type AddressInfo, type Server } from "node:net";
import { createEgressProxy, isPublicAddress, type EgressOptions } from "./egress";

const PUBLIC_ADDRESS = "93.184.215.14";
const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

/** A proxy whose public addresses all lead to a local echo server. */
async function setup(options: Partial<EgressOptions> = {}) {
    const echo: Server = createServer((socket) => void socket.on("error", () => {}).pipe(socket));
    await new Promise<void>((done) => echo.listen(0, "127.0.0.1", done));
    const dialled: string[] = [];
    const proxy = await createEgressProxy({
        maxBytes: 1_000_000,
        resolve: async () => [PUBLIC_ADDRESS],
        dial: (address, port) => {
            dialled.push(`${address}:${port}`);
            return connect({ host: "127.0.0.1", port: (echo.address() as AddressInfo).port });
        },
        ...options,
    });
    cleanups.push(() => proxy.close(), () => echo.close());

    /** Connects through the proxy, sends some data and returns the SOCKS reply code and what came back. */
    const request = (host: string, port: number, payload = "ping") => new Promise<{ code?: number; echoed: string }>((done) => {
        const socket = connect({ host: "127.0.0.1", port: Number(new URL(proxy.url).port) });
        let received: Buffer = Buffer.alloc(0);
        const finish = () => {
            socket.destroy();
            done({ code: received[3], echoed: received.subarray(12).toString() });
        };
        socket.on("connect", () => {
            const name = Buffer.from(host);
            const portBytes = Buffer.from([port >> 8, port & 255]);
            socket.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0, 3, name.length]), name, portBytes]));
        });
        socket.on("data", (chunk: Buffer) => {
            const wasOpen = received.length >= 12;
            received = Buffer.concat([received, chunk]);
            if (!wasOpen && received.length >= 12 && received[3] === 0) {
                socket.write(payload);
            }
            if (received.length >= 12 + payload.length) {
                finish();
            }
        });
        socket.on("error", finish);
        socket.on("close", finish);
    });
    return { proxy, request, dialled };
}

test.each([
    "127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "100.82.53.91", "0.0.0.0", "224.0.0.1",
    "::1", "::", "fe80::1", "fd7a:115c:a1e0::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:db8::1",
    "localhost", "",
])("%p is not public", (address) => {
    expect(isPublicAddress(address)).toBe(false);
});

test.each(["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111"])("%p is public", (address) => {
    expect(isPublicAddress(address)).toBe(true);
});

describe("egress proxy", () => {
    test("connects to the address it checked, without resolving the name again", async () => {
        const { request, dialled } = await setup();
        expect(await request("example.com", 443)).toEqual({ code: 0, echoed: "ping" });
        expect(dialled).toEqual([`${PUBLIC_ADDRESS}:443`]);
    });

    test("refuses private targets, however they are written", async () => {
        const { proxy, request, dialled } = await setup({
            resolve: async (host) => host === "mixed.test" ? [PUBLIC_ADDRESS, "10.0.0.1"] : ["127.0.0.1"],
        });
        for (const host of ["rebind.test", "mixed.test", "192.168.1.1", "::1", "2130706433"]) {
            expect((await request(host, 80)).code).toBe(2);
        }
        expect(proxy.refusals()).toBe(5);
        expect(dialled).toEqual([]);
    });

    test("refuses ports that aren't for websites", async () => {
        const { request, dialled } = await setup();
        expect((await request("example.com", 22)).code).toBe(2);
        expect(dialled).toEqual([]);
    });

    test("reports a name that doesn't resolve as unreachable, not as refused", async () => {
        const { proxy, request } = await setup({ resolve: () => Promise.reject(new Error("ENOTFOUND")) });
        expect((await request("nowhere.test", 443)).code).toBe(4);
        expect(proxy.refusals()).toBe(0);
    });

    test("cuts every connection once the data allowance is used up", async () => {
        const { proxy, request } = await setup({ maxBytes: 1_000 });
        await request("example.com", 443, "x".repeat(5_000));
        expect(proxy.isExhausted()).toBe(true);
        expect((await request("example.com", 443)).code).toBeUndefined();
    });
});
