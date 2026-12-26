import type { Browser, BrowserContext, Page } from "playwright-core";
import { createQueue } from "../queue";
import { createRedactor, type Redactor } from "../secrets/redactor";
import { createEgressProxy, type EgressOptions, type EgressProxy } from "./egress";
import { createMemoryProfileStore, type ProfileStore, type SavedProfile } from "./profile";

/** The owner's own browser. It keeps cookies and tabs, and every run of the assistant can use it. */
export const MAIN_SESSION = "main";

export const LIMITS = {
    /** Each one is a browser of its own, at roughly 200 to 400 MB. The main browser counts too. */
    sessions: 2,
    pagesPerSession: 6,
    /** For each launch of a browser. */
    bytesPerSession: 150 * 1024 * 1024,
    /** Long enough for the owner to see an approval request and tap. */
    idleMs: 10 * 60_000,
    /** Isolated sessions only. The main browser has no time limit. */
    lifetimeMs: 30 * 60_000,
    /** The main browser then shuts down to free memory, and opens again with the same cookies and tabs. */
    mainIdleMs: 15 * 60_000,
    /** For each tab that the main browser opens again. A page that doesn't load in time stays as it is. */
    restoreMs: 10_000,
    /** A hung page could keep the browser from saving, and so from closing. */
    saveMs: 5_000,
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
    /** The main browser, which keeps its cookies and tabs. Everything else is isolated and forgets them. */
    persistent: boolean;
    /** The tab the assistant works in. A tab that a page opens becomes it, so a link that opens a new tab is followed. */
    page(): Page;
    tabs(): Page[];
    /** Such as t2. It stays the same while the browser runs. */
    tabId(page: Page): string;
    focus(page: Page): void;
    /** Opens an empty tab and works in it. */
    newTab(): Promise<Page>;
    proxy: EgressProxy;
    /**
     * Set once the owner let a password or similar into an isolated session. It may be signed in from then on.
     * Never set on the main browser, which may always be signed in and has rules of its own.
     */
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
    /** Saves the main browser's cookies and tabs. Does nothing for other sessions. */
    persist(): Promise<void>;
    /** The main browser is saved first, unless `keep` is false. */
    close(reason: string, keep?: boolean): Promise<void>;
}

interface SessionsOptions {
    /** Defaults to the browser that Playwright installs. */
    executablePath?: string;
    limits?: Partial<typeof LIMITS>;
    egress?: Partial<EgressOptions>;
    /** Where the main browser keeps its cookies and tabs. Defaults to memory, which a restart clears. */
    profile?: ProfileStore;
}

const isWebAddress = (address: string) => /^https?:/.test(address);

/** Opens the tabs of a saved profile again, in parallel. A page that fails to load stays where it got. */
async function restoreTabs(context: BrowserContext, saved: SavedProfile | undefined, limits: typeof LIMITS) {
    const addresses = saved?.tabs.filter(isWebAddress).slice(0, limits.pagesPerSession) ?? [];
    if (addresses.length === 0) {
        return { pages: [await context.newPage()], active: 0 };
    }
    // One after the other, so that the tabs keep their order. They load in parallel.
    const pages: Page[] = [];
    for (const _ of addresses) {
        pages.push(await context.newPage());
    }
    await Promise.all(pages.map((page, index) =>
        page.goto(addresses[index]!, { waitUntil: "domcontentloaded", timeout: limits.restoreMs }).catch(() => {})));
    return { pages, active: Math.min(Math.max(saved?.active ?? 0, 0), pages.length - 1) };
}

/**
 * Runs browsers that share nothing with each other. The main one keeps its cookies and tabs in `profile`, shuts
 * down when idle and opens again with them. The others live only in memory and end by themselves.
 */
export function createBrowserSessions({ executablePath, limits: overrides, egress, profile = createMemoryProfileStore() }: SessionsOptions = {}) {
    const limits = { ...LIMITS, ...overrides };
    const sessions = new Map<string, OpenSession>();
    // One start at a time, so that several calls in one step can't exceed the limit.
    const startInOrder = createQueue();
    let stopped = false;

    async function start(persistent: boolean): Promise<OpenSession> {
        if (stopped) {
            throw new BrowserError("The bot is shutting down.");
        }
        // It may have started while this call waited for its turn.
        const running = persistent ? sessions.get(MAIN_SESSION) : undefined;
        if (running) {
            return running;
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
            const saved = persistent
                ? await profile.load().catch(() => {
                    console.error("Could not read the main browser's saved cookies and tabs. It starts without them.");
                    return undefined;
                })
                : undefined;
            const options = {
                acceptDownloads: false,
                serviceWorkers: "block",
                viewport: { width: 1280, height: 800 },
                timezoneId: "Europe/Vienna",
            } as const;
            // A damaged profile must not keep the main browser from starting.
            const context = await browser.newContext({ ...options, storageState: saved?.storage })
                .catch(() => browser.newContext(options));
            context.setDefaultTimeout(limits.actionMs);
            context.setDefaultNavigationTimeout(limits.navigationMs);
            // Backs up the launch flags: without WebRTC, there is nothing left that speaks UDP.
            await context.addInitScript(() => {
                for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport"]) {
                    Reflect.deleteProperty(globalThis, name);
                }
            });
            const tabIds = new WeakMap<Page, string>();
            let tabCount = 0;
            const tabId = (page: Page) => {
                let found = tabIds.get(page);
                if (!found) {
                    found = `t${++tabCount}`;
                    tabIds.set(page, found);
                }
                return found;
            };
            const restored = await restoreTabs(context, saved, limits);
            restored.pages.forEach(tabId);
            let active = restored.pages[restored.active]!;
            context.on("page", (page) => {
                if (context.pages().length > limits.pagesPerSession) {
                    void page.close().catch(() => {});
                    return;
                }
                tabId(page);
                active = page;
            });

            const id = persistent ? MAIN_SESSION : crypto.randomUUID().slice(0, 8);
            /** What was saved last, so that an unchanged profile isn't written again. */
            let lastSaved = saved ? JSON.stringify(saved) : "";
            const { promise: ended, reject: end } = Promise.withResolvers<never>();
            // Usually nobody is waiting when a session ends.
            ended.catch(() => {});

            let idleTimer: ReturnType<typeof setTimeout> | undefined;
            const lifetimeTimer = persistent ? undefined : setTimeout(
                () => void session.close("This browser session reached its time limit and was closed."),
                limits.lifetimeMs,
            );

            const session: OpenSession = {
                id,
                persistent,
                page() {
                    if (active.isClosed()) {
                        const last = context.pages().at(-1);
                        if (!last) {
                            throw new BrowserError("No tab is open in this browser. Open an address.");
                        }
                        active = last;
                    }
                    return active;
                },
                tabs: () => context.pages(),
                tabId,
                focus(page) {
                    active = page;
                },
                async newTab() {
                    if (context.pages().length >= limits.pagesPerSession) {
                        throw new BrowserError(`All ${limits.pagesPerSession} tabs are open. Close one with browserTabs first.`);
                    }
                    const page = await context.newPage();
                    active = page;
                    return page;
                },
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
                    idleTimer = persistent
                        ? setTimeout(() => void session.close("The main browser was idle, so it shut down. Its cookies and tabs are kept."), limits.mainIdleMs)
                        : setTimeout(() => void session.close("This browser session was idle for too long and was closed."), limits.idleMs);
                },
                async persist() {
                    if (!persistent) {
                        return;
                    }
                    try {
                        const tabs = context.pages().filter((page) => isWebAddress(page.url()));
                        const storage = await Promise.race([
                            context.storageState(),
                            Bun.sleep(limits.saveMs).then(() => Promise.reject(new Error("timeout"))),
                        ]);
                        const current: SavedProfile = {
                            storage,
                            tabs: tabs.map((page) => page.url()),
                            active: Math.max(tabs.indexOf(active), 0),
                        };
                        const json = JSON.stringify(current);
                        if (json !== lastSaved) {
                            await profile.save(current);
                            lastSaved = json;
                        }
                    } catch {
                        // Not the error itself, which could quote an address.
                        console.error("Could not save the main browser's cookies and tabs.");
                    }
                },
                async close(reason, keep = true) {
                    if (!sessions.delete(id)) {
                        return;
                    }
                    clearTimeout(idleTimer);
                    clearTimeout(lifetimeTimer);
                    end(new BrowserError(reason));
                    if (keep && browser.isConnected()) {
                        await session.persist();
                    }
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
        const session = id === undefined ? await startInOrder(() => start(false))
            : id === MAIN_SESSION ? sessions.get(id) ?? await startInOrder(() => start(true))
            : sessions.get(id);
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
                    // After every task, so that a crash or restart loses as little as possible.
                    await session.persist();
                }
            }
        });
    }

    /** Signs the main browser out of everything and closes its tabs. */
    async function forget() {
        await sessions.get(MAIN_SESSION)?.close("The main browser's cookies and tabs were deleted.", false);
        await profile.clear();
    }

    /** Handles `/browser` and returns the reply: the main browser's tabs, also while it is shut down. */
    async function handleCommand(action?: string): Promise<string> {
        if (action === "forget") {
            await forget();
            return "Deleted my browser's cookies and tabs. It is signed out of everything.";
        }
        if (action) {
            return "Usage: /browser or /browser forget";
        }
        const running = sessions.get(MAIN_SESSION);
        const tabs = running
            ? running.tabs().map((page) => page.url()).filter(isWebAddress)
            : (await profile.load().catch(() => undefined))?.tabs ?? [];
        return [
            running ? "My browser is open." : "My browser is shut down and opens again when I need it.",
            tabs.length > 0 ? `Tabs:\n${tabs.map((tab) => `- ${running?.secrets.hide(tab) ?? tab}`).join("\n")}` : "No tabs are open.",
            profile.durable ? "Its cookies and tabs survive restarts." : "Without SECRETS_KEY, its cookies and tabs are lost when I restart.",
            "/browser forget signs it out of everything.",
        ].join("\n\n");
    }

    return {
        use,
        get: (id: string): Session | undefined => sessions.get(id),
        list: (): Session[] => [...sessions.values()],
        /** The main browser shuts down and keeps its cookies and tabs. Any other session is deleted. */
        close: async (id: string) => sessions.get(id)?.close(id === MAIN_SESSION
            ? "The main browser was shut down. Its cookies and tabs are kept."
            : "This browser session was closed."),
        forget,
        handleCommand,
        /** For shutdown. Nothing can be opened afterwards. The main browser keeps its cookies and tabs for the next start. */
        async closeAll() {
            stopped = true;
            await Promise.all([...sessions.values()].map((session) => session.close("The bot is shutting down.")));
        },
    };
}

export type BrowserSessions = ReturnType<typeof createBrowserSessions>;
