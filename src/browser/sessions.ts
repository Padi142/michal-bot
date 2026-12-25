import type { Browser, Page } from "playwright-core";
import { createQueue } from "../queue";
import { createRedactor, type Redactor } from "../secrets/redactor";
import { createEgressProxy, type EgressOptions, type EgressProxy } from "./egress";

export const LIMITS = {
    /** Each one is a browser of its own, at roughly 200 to 400 MB. */
    sessions: 2,
    pagesPerSession: 4,
    bytesPerSession: 150 * 1024 * 1024,
    /** Long enough for the owner to see an approval request and tap. */
    idleMs: 10 * 60_000,
    lifetimeMs: 30 * 60_000,
    /** For everything one tool call does. */
    operationMs: 45_000,
    launchMs: 20_000,
    navigationMs: 20_000,
    actionMs: 8_000,
};

/** Its message is written for the model and the owner, and never quotes a page. */
export class BrowserError extends Error {}

const LAUNCH_ARGS = [
    // UDP would bypass the proxy. The proxy setting already rules out QUIC and direct TCP connections.
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-quic",
    // Names are resolved by the proxy only.
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
    "--dns-prefetch-disable",
    "--renderer-process-limit=4",
    "--js-flags=--max-old-space-size=512",
    "--disk-cache-size=52428800",
];

/** Without a sandbox, a browser bug would give a web page the rights of the browser's user. So there is no fallback. */
function explainLaunchError(error: unknown): BrowserError {
    const message = error instanceof Error ? error.message : String(error);
    if (/sandbox|operation not permitted/i.test(message)) {
        return new BrowserError("The browser's sandbox can't start here, so I won't open web pages. The container needs the seccomp profile from docker/seccomp.json; see \"Browser\" in the README.");
    }
    if (/executable doesn't exist|ENOENT/i.test(message)) {
        return new BrowserError("No browser is installed. See \"Browser\" in the README.");
    }
    return new BrowserError(`The browser could not start: ${message.split("\n")[0]}`);
}

async function launch(proxy: EgressProxy, executablePath: string | undefined): Promise<Browser> {
    // Loaded on first use, because most runs never need it.
    const { chromium } = await import("playwright-core");
    return chromium.launch({
        executablePath,
        chromiumSandbox: true,
        // Not the bot's own environment, which is full of secrets.
        env: { PATH: Bun.env.PATH ?? "/usr/bin:/bin", HOME: "/tmp" },
        proxy: { server: proxy.url },
        args: LAUNCH_ARGS,
        timeout: LIMITS.launchMs,
        // `closeAll` runs on shutdown instead. Playwright's own handlers would end the bot's process.
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
    });
}

export interface Session {
    id: string;
    /** The newest open page, so a link that opens a new tab is followed. */
    page(): Page;
    proxy: EgressProxy;
    /** Set once the owner let a password or similar into it. It may be signed in from then on. */
    sensitive: boolean;
    /** What the owner entered without the model seeing it. Whatever leaves the session has to go through it. */
    secrets: Redactor;
    /** What the owner was asked to approve, by tool call. */
    shown: Map<string, string>;
}

interface OpenSession extends Session {
    lastUsed: number;
    inOrder: ReturnType<typeof createQueue>;
    /** Rejects once the session ends, whatever the reason. */
    ended: Promise<never>;
    touch(): void;
    close(reason: string): Promise<void>;
}

interface SessionsOptions {
    /** Defaults to the browser that Playwright installs. */
    executablePath?: string;
    limits?: Partial<typeof LIMITS>;
    egress?: Partial<EgressOptions>;
}

/** Runs isolated browsers that share nothing, live only in memory, and end by themselves. */
export function createBrowserSessions({ executablePath, limits: overrides, egress }: SessionsOptions = {}) {
    const limits = { ...LIMITS, ...overrides };
    const sessions = new Map<string, OpenSession>();
    // One start at a time, so that several calls in one step can't exceed the limit.
    const startInOrder = createQueue();
    let stopped = false;

    async function start(): Promise<OpenSession> {
        if (stopped) {
            throw new BrowserError("The bot is shutting down.");
        }
        while (sessions.size >= limits.sessions) {
            const oldest = [...sessions.values()].reduce((a, b) => a.lastUsed <= b.lastUsed ? a : b);
            await oldest.close("This browser session was closed to make room for a newer one.");
        }

        const proxy = await createEgressProxy({ maxBytes: limits.bytesPerSession, ...egress });
        const browser = await launch(proxy, executablePath).catch((error: unknown) => {
            proxy.close();
            throw explainLaunchError(error);
        });

        try {
            const context = await browser.newContext({
                acceptDownloads: false,
                serviceWorkers: "block",
                viewport: { width: 1280, height: 800 },
                timezoneId: "Europe/Vienna",
            });
            context.setDefaultTimeout(limits.actionMs);
            context.setDefaultNavigationTimeout(limits.navigationMs);
            // Backs up the launch flags: without WebRTC, there is nothing left that speaks UDP.
            await context.addInitScript(() => {
                for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport"]) {
                    Reflect.deleteProperty(globalThis, name);
                }
            });
            const first = await context.newPage();
            context.on("page", (page) => {
                if (context.pages().length > limits.pagesPerSession) {
                    void page.close().catch(() => {});
                }
            });

            const id = crypto.randomUUID().slice(0, 8);
            const { promise: ended, reject: end } = Promise.withResolvers<never>();
            // Usually nobody is waiting when a session ends.
            ended.catch(() => {});

            let idleTimer: ReturnType<typeof setTimeout> | undefined;
            const lifetimeTimer = setTimeout(
                () => void session.close("This browser session reached its time limit and was closed."),
                limits.lifetimeMs,
            );

            const session: OpenSession = {
                id,
                page: () => context.pages().at(-1) ?? first,
                proxy,
                sensitive: false,
                secrets: createRedactor(),
                shown: new Map(),
                lastUsed: Date.now(),
                inOrder: createQueue(),
                ended,
                touch() {
                    session.lastUsed = Date.now();
                    clearTimeout(idleTimer);
                    idleTimer = setTimeout(
                        () => void session.close("This browser session was idle for too long and was closed."),
                        limits.idleMs,
                    );
                },
                async close(reason) {
                    if (!sessions.delete(id)) {
                        return;
                    }
                    clearTimeout(idleTimer);
                    clearTimeout(lifetimeTimer);
                    end(new BrowserError(reason));
                    proxy.close();
                    await browser.close().catch((error: unknown) =>
                        console.error("Could not close a browser:", error instanceof Error ? error.message : error));
                },
            };
            browser.on("disconnected", () => void session.close("The browser stopped unexpectedly."));
            sessions.set(id, session);
            session.touch();
            return session;
        } catch (error) {
            proxy.close();
            await browser.close().catch(() => {});
            throw error;
        }
    }

    /**
     * Runs one task at a time in a session, or in a new one without an ID. A task that takes too long, or
     * that the owner stops, ends the session: that is the only way to be sure the page does nothing more.
     */
    async function use<T>(
        id: string | undefined,
        abortSignal: AbortSignal | undefined,
        task: (session: Session) => Promise<T>,
    ): Promise<T> {
        abortSignal?.throwIfAborted();
        const session = id === undefined ? await startInOrder(start) : sessions.get(id);
        if (!session) {
            throw new BrowserError(`There is no open browser session "${id}". It may have been closed after being idle. Open the address again without a session.`);
        }

        return session.inOrder(async () => {
            session.touch();
            const onAbort = () => void session.close("The owner stopped this.");
            const timer = setTimeout(
                () => void session.close("The page took too long, so the browser session was closed."),
                limits.operationMs,
            );
            abortSignal?.addEventListener("abort", onAbort, { once: true });
            if (abortSignal?.aborted) {
                onAbort();
            }
            try {
                // It may have ended while this task was waiting for its turn.
                return await (sessions.has(session.id) ? Promise.race([session.ended, task(session)]) : session.ended);
            } catch (error) {
                // Playwright quotes addresses and what it was typing.
                throw session.secrets.isEmpty()
                    ? error
                    : new BrowserError(session.secrets.hide(error instanceof Error ? error.message.split("\n")[0]! : "The browser failed."));
            } finally {
                clearTimeout(timer);
                abortSignal?.removeEventListener("abort", onAbort);
                if (sessions.has(session.id)) {
                    session.touch();
                }
            }
        });
    }

    return {
        use,
        get: (id: string): Session | undefined => sessions.get(id),
        list: (): Session[] => [...sessions.values()],
        close: async (id: string) => sessions.get(id)?.close("This browser session was closed."),
        /** For shutdown. Nothing can be opened afterwards. */
        async closeAll() {
            stopped = true;
            await Promise.all([...sessions.values()].map((session) => session.close("The bot is shutting down.")));
        },
    };
}

export type BrowserSessions = ReturnType<typeof createBrowserSessions>;
