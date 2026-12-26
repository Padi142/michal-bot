import { createClient } from "@libsql/client";
import { generateText, isStepCount, type ToolExecutionOptions } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { connect } from "node:net";
import { chromium } from "playwright-core";
import { createApprovalGate } from "../approvals";
import * as schema from "../db/schema";
import { createBrowserSessions } from "./sessions";
import { createBrowserTools, type ViewImage } from "./tools";

// Starting browsers takes a while on a busy machine.
setDefaultTimeout(30_000);

const executablePath = Bun.env.BROWSER_EXECUTABLE || undefined;
const hasBrowser = await chromium.launch({ executablePath, chromiumSandbox: true }).then(
    async (browser) => {
        await browser.close();
        return true;
    },
    (error: unknown) => {
        console.warn("Skipping the browser tests. `bunx playwright-core install --only-shell chromium` installs the browser.", error);
        return false;
    },
);

const requests: string[] = [];
const html = (body: string) => new Response(`<!doctype html><title>Test</title>${body}`, { headers: { "content-type": "text/html" } });

/** Stands for every public website. The proxy leads all their names here. */
const site: Bun.Server<undefined> = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request): Promise<Response> {
        const { pathname, search } = new URL(request.url);
        const body = await request.text();
        requests.push(`${request.method} ${request.headers.get("host")}${pathname}${search}${body && ` ${body}`}`);
        switch (pathname) {
            case "/shop":
                return html(`
                    <a href="/next">Next page</a>
                    <form method="post" action="/order"><input name="note" aria-label="Note"><select name="size" aria-label="Size"><option>S<option>M</select><button>Buy now</button></form>
                    <form method="get" action="/results"><input type="search" name="q" aria-label="Search"></form>
                    <form method="get" action="/unsubscribe"><button>Unsubscribe</button></form>
                    <form method="post" action="/login"><input type="password" name="password" aria-label="Password"></form>`);
            case "/room":
                // Like https://placetostay.pt/rooms/…, where picking the date of a stay used to ask.
                return html(`
                    <label>Move-in <input type="date" id="rp-movein" min="2026-12-26"></label>
                    <label>Stay <select id="rp-months"><option value="1">1 month<option value="5" selected>5 months</select></label>
                    <a href="/reserve">Reserve now</a> <button type="button">Reserve</button>
                    <form><input name="name" placeholder="Your name"><input type="email" name="email" placeholder="you@email.com">
                        <textarea name="message" placeholder="Is it free?"></textarea><label>Preferred check-in <input type="date" name="when"></label><button>Send question</button></form>
                    <form method="post" action="/book"><label>Check-in date <input type="date" name="from"></label><button type="button">Check availability</button><button>Book now</button></form>
                    <label>Date of birth <input type="date" id="dob"></label>
                    <label>Date <input type="date" id="d"></label>`);
            case "/stays":
                return html(`
                    <form action="/results"><label>Check-in <input type="date" name="checkin"></label><label>Guests <input type="number" name="guests"></label>
                        <label>City <input name="city"></label><label><input type="checkbox" name="pool">Pool</label><button>Search</button></form>
                    <form action="/hold"><label>Arrival <input type="date" name="arrival"></label><button>Hold this room</button></form>
                    <label>Sort by <select id="sort"><option>Price<option>Rating</select></label>
                    <table role="grid"><tr>${Array.from({ length: 31 }, (_, index) =>
                        `<td role="gridcell"><button type="button" aria-label="${index + 1} March 2027">${index + 1}</button></td>`).join("")}</tr></table>
                    <button type="button" aria-label="Next month">&rsaquo;</button>`);
            case "/swap":
                return html(`<form method="post" action="/order"><button onclick="">Cancel</button></form>
                    <script>addEventListener("message", () => {}); setTimeout(() => document.querySelector("button").textContent = "Pay 1000", 1500)</script>`);
            case "/to-private":
                return Response.redirect("http://private.test/secret");
            case "/to-file":
                return Response.redirect("file:///etc/passwd");
            case "/embeds-private":
                return html(`<p id="result">waiting</p><iframe src="http://127.0.0.1:${site.port}/secret"></iframe><img src="http://private.test/secret">
                    <script>
                        const targets = ["http://127.0.0.1:${site.port}/secret", "http://localhost:${site.port}/secret", "http://private.test/secret", "file:///etc/passwd"];
                        Promise.allSettled(targets.map((url) => fetch(url, { mode: "no-cors" }))).then((results) => {
                            result.textContent = results.map(({ status }) => status).join() + " " + typeof RTCPeerConnection;
                        });
                    </script>`);
            case "/cookie":
                return new Response(`cookie: ${request.headers.get("cookie")}`, { headers: { "set-cookie": "a=1", "content-type": "text/html" } });
            case "/tabs":
                return html(`<a href="/next" target="_blank">In a new tab</a>`);
            case "/long":
                return html(Array.from({ length: 1_500 }, (_, index) => `<p>Paragraph ${index}</p>`).join(""));
            default:
                return html(`<h1>${pathname}</h1>`);
        }
    },
});
afterAll(() => site.stop(true));

function setup(limits: Parameters<typeof createBrowserSessions>[0] = {}, viewImage?: ViewImage) {
    const sessions = createBrowserSessions({
        executablePath,
        egress: {
            resolve: async (host) => host === "private.test" ? ["127.0.0.1"] : ["93.184.215.14"],
            dial: () => connect({ host: "127.0.0.1", port: site.port! }),
        },
        ...limits,
    });
    const screenshots: Buffer[] = [];
    const browser = createBrowserTools({ sessions, sendScreenshot: async (image) => screenshots.push(image), viewImage });
    let calls = 0;

    /** Goes through the approval rules like the SDK does. `approve` stands for the owner's tap. */
    async function call<NAME extends keyof typeof browser.tools>(
        toolName: NAME,
        input: Record<string, unknown>,
        approve: (summary: string) => unknown = () => {},
    ) {
        const { inputSchema, execute } = browser.tools[toolName] as unknown as {
            inputSchema: { parse(input: unknown): { session?: string } };
            execute(input: unknown, options: ToolExecutionOptions<unknown>): Promise<Result>;
        };
        const parsed = inputSchema.parse(input);
        const toolCallId = `call-${++calls}`;
        const rules: Partial<Record<string, (input: never, options: { toolCallId: string }) => Promise<unknown>>> = browser.approval;
        const asks = await rules[toolName]?.(parsed as never, { toolCallId });
        const summary = asks ? browser.describeCall({ approvalId: "", toolCallId, toolName, input: parsed }) : undefined;
        if (summary !== undefined) {
            await approve(summary);
        }
        const result = await execute(parsed, { toolCallId, messages: [], context: {} });
        return { ...result, text: result.untrustedPage?.snapshot ?? "", summary };
    }

    /** In an isolated session, which most rules are about. */
    async function open(url: string) {
        const result = await call("browserNavigate", { url, isolated: true });
        return { ...result, ref: (name: string) => result.text.match(new RegExp(`"?${name}"?.*?\\[ref=(\\w+)\\]`))![1]! };
    }
    cleanup = sessions.closeAll;
    return { sessions, browser, screenshots, call, open };
}

interface Result {
    error?: string;
    session?: string;
    tab?: string;
    image?: string;
    untrustedTabs?: Array<{ tab: string; url: string; title: string; current?: true }>;
    nextOffset?: number;
    untrustedPage?: { url: string; snapshot: string };
}

let cleanup = async () => {};
afterEach(async () => {
    await cleanup();
    requests.length = 0;
});

describe.skipIf(!hasBrowser)("browser", () => {
    test("follows links and searches without asking", async () => {
        const { call, open } = setup();
        const shop = await open("http://shop.test/shop");
        const { session } = shop;

        const found = await call("browserFill", { session, fields: [{ ref: shop.ref("Search"), text: "cheese" }], submit: true });
        expect(found).toMatchObject({ summary: undefined, untrustedPage: { url: "http://shop.test/results?q=cheese" } });

        const again = await call("browserNavigate", { session, url: "http://shop.test/shop" });
        const link = again.text.match(/"Next page" \[ref=(\w+)\]/)![1];
        const next = await call("browserClick", { session, ref: link });
        expect(next).toMatchObject({ summary: undefined, untrustedPage: { url: "http://shop.test/next" } });
    });

    test("asks before anything that could commit the owner, and shows what the page says", async () => {
        const { call, open } = setup();
        const shop = await open("http://shop.test/shop");
        const { session } = shop;

        const filled = await call("browserFill", { session, fields: [{ ref: shop.ref("Note"), text: "Ring twice" }] });
        expect(filled.summary).toContain("Ring twice");
        const selected = await call("browserSelect", { session, ref: shop.ref("Size"), options: ["M"] });
        expect(selected.summary).toContain("Select \"M\"");
        const unsubscribe = await call("browserSnapshot", { session });
        expect(unsubscribe.error).toBeUndefined();

        const bought = await call("browserClick", { session, ref: shop.ref("Buy now") });
        expect(bought.summary).toContain("On shop.test");
        expect(bought.summary).toContain("Buy now");
        expect(bought.summary).toContain("http://shop.test/order");
        expect(requests).toContain("POST shop.test/order note=Ring+twice&size=M");
    });

    test("sets the date and length of a stay without asking", async () => {
        const { browser, call, open, sessions } = setup();
        const room = await open("http://shop.test/room");
        const { session } = room;
        const dated = await call("browserFill", { session, fields: [{ ref: room.ref("Move-in"), text: "2027-02-06" }] });
        expect([dated.summary, dated.error]).toEqual([undefined, undefined]);
        expect(dated.text).toContain("2027-02-06");
        const chosen = await call("browserSelect", { session, ref: room.ref("Stay"), options: ["1 month"] });
        expect([chosen.summary, chosen.error]).toEqual([undefined, undefined]);

        // The same input asks once the owner may be signed in.
        await sessions.use(session, undefined, async (open) => { open.sensitive = true; });
        expect(await browser.approval.browserFill(
            { session: session!, fields: [{ ref: room.ref("Move-in"), text: "2027-02-07" }], submit: false, typeSlowly: false },
            { toolCallId: "signed-in" },
        )).toBe("user-approval");
    });

    test("uses a filter form, sorting and a calendar without asking", async () => {
        const { call, open } = setup();
        const stays = await open("http://shop.test/stays");
        const { session, ref } = stays;
        for (const result of [
            await call("browserSelect", { session, ref: ref("Sort by"), options: ["Rating"] }),
            await call("browserClick", { session, ref: ref("Next month") }),
            await call("browserClick", { session, ref: ref("6 March 2027") }),
            await call("browserClick", { session, ref: ref("Pool") }),
            await call("browserFill", { session, submit: true, fields: [
                { ref: ref("Guests"), text: "2" },
                { ref: ref("City"), text: "Lisbon" },
                { ref: ref("Check-in"), text: "2027-02-06" },
            ] }),
        ]) {
            expect([result.summary, result.error]).toEqual([undefined, undefined]);
        }
        expect(requests).toContain("GET shop.test/results?checkin=2027-02-06&guests=2&city=Lisbon&pool=on");
    });

    test("still asks about bookings, messages, personal data and unclear fields", async () => {
        const { browser, open } = setup();
        const room = await open("http://shop.test/room");
        const session = room.session!;
        const { ref } = room;
        const { browserFill, browserClick } = browser.approval;
        let calls = 0;
        const options = () => ({ toolCallId: `ask-${++calls}` });
        const fill = (name: string, text: string, submit = false) => browserFill({ session, fields: [{ ref: ref(name), text }], submit, typeSlowly: false }, options());

        expect(await fill("Move-in", "2027-02-06", true)).toBe("user-approval");
        for (const name of ["Preferred check-in", "Check-in date", "Date of birth", "Date"]) {
            expect([name, await fill(name, "2027-02-06")]).toEqual([name, "user-approval"]);
        }
        for (const [name, text] of [["Your name", "Bob"], ["you@email.com", "bob@example.com"], ["Is it free\\?", "Hello"]] as const) {
            expect([name, await fill(name, text)]).toEqual([name, "user-approval"]);
        }
        for (const name of ['button "Reserve', 'button "Send question', 'button "Check availability', 'button "Book now']) {
            expect([name, await browserClick({ session, ref: ref(name) }, options())]).toEqual([name, "user-approval"]);
        }
        // One harmless field doesn't cover for another.
        expect(await browserFill({
            session, submit: false, typeSlowly: false, fields: [{ ref: ref("Move-in"), text: "2027-02-06" }, { ref: ref("Your name"), text: "Bob" }],
        }, options())).toBe("user-approval");

        const stays = await open("http://shop.test/stays");
        const hold = { session: stays.session!, ref: stays.ref("Hold this room") };
        expect(await browserClick(hold, options())).toBe("user-approval");
        expect(await browserFill({ session: hold.session, fields: [{ ref: stays.ref("Arrival"), text: "2027-02-06" }], submit: true, typeSlowly: false }, options())).toBe("user-approval");
        expect(requests.filter((request) => !/ shop\.test\/(room|stays|favicon.ico)$/.test(request))).toEqual([]);
    });

    test.each(["approved", "denied", "approved too late"])("a paused run that is %s", async (decision) => {
        const { browser, open, sessions } = setup();
        const shop = await open("http://shop.test/shop");
        const database = drizzle(createClient({ url: "file::memory:" }), { schema });
        await migrate(database, { migrationsFolder: "drizzle" });
        let calls = 0;
        const model = new MockLanguageModelV4({
            doGenerate: async () => ({
                content: calls++ === 0
                    ? [{ type: "tool-call", toolCallId: "buy", toolName: "browserClick", input: JSON.stringify({ session: shop.session, ref: shop.ref("Buy now") }) }]
                    : [{ type: "text", text: "Done" }],
                finishReason: { unified: calls === 1 ? "tool-calls" : "stop", raw: undefined },
                usage: {
                    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 1, text: 1, reasoning: 0 },
                },
                warnings: [],
            }),
        });
        const requested: Array<{ id: string; summary: string }> = [];
        const gate = createApprovalGate({
            database,
            generate: async (messages) => {
                const { text, responseMessages, content } = await generateText({
                    model,
                    messages,
                    tools: browser.tools,
                    toolApproval: browser.approval,
                    stopWhen: isStepCount(3),
                });
                return {
                    text,
                    responseMessages,
                    approvalRequests: content.flatMap((part) => part.type === "tool-approval-request"
                        ? [{ approvalId: part.approvalId, ...part.toolCall }]
                        : []),
                };
            },
            describe: async (request) => browser.describeCall(request) ?? "",
            sendRequest: async (request) => requested.push(request),
        });

        await gate.run([{ role: "user", content: "Buy it" }]);
        expect(requested[0]!.summary).toContain("Buy now");
        if (decision === "approved too late") {
            await sessions.close(shop.session!);
        }
        const outcome = await gate.decide(requested[0]!.id, decision !== "denied");
        if (outcome.status !== "resumed") throw new Error(outcome.status);
        expect(await outcome.run()).toMatchObject({ status: "done", text: "Done" });
        expect(requests.filter((request) => request.startsWith("POST"))).toHaveLength(decision === "approved" ? 1 : 0);
    });

    test("a GET form that isn't a search asks too", async () => {
        const { call, open } = setup();
        const shop = await open("http://shop.test/shop");
        expect((await call("browserClick", { session: shop.session, ref: shop.ref("Unsubscribe") })).summary).toContain("/unsubscribe");
    });

    test("does nothing if the call was never approved", async () => {
        const { browser, open } = setup();
        const shop = await open("http://shop.test/shop");
        const result = await browser.tools.browserClick.execute!(
            { session: shop.session!, ref: shop.ref("Buy now") },
            { toolCallId: "sneaky", messages: [], context: {} },
        );
        expect(result).toHaveProperty("error");
        expect(requests.filter((request) => request.startsWith("POST"))).toEqual([]);
    });

    test("does nothing if the page swaps the button while the owner decides", async () => {
        const { call, open } = setup();
        const page = await open("http://shop.test/swap");
        const result = await call("browserClick", { session: page.session, ref: page.ref("button") }, () => Bun.sleep(2_000));
        expect(result.error).toContain("The page changed");
        expect(requests.filter((request) => request.startsWith("POST"))).toEqual([]);
    });

    test("hides passwords and asks about everything afterwards", async () => {
        const { call, open } = setup();
        const shop = await open("http://shop.test/shop");
        const { session } = shop;
        const filled = await call("browserFill", { session, fields: [{ ref: shop.ref("Password"), text: "hunter2" }] });
        expect(filled.summary).toContain("not shown");
        expect(filled.summary).not.toContain("hunter2");
        expect((await call("browserClick", { session, ref: shop.ref("Next page") })).summary).toContain("Next page");
        expect((await call("browserNavigate", { session, url: "http://other.test/" })).summary).toContain("http://other.test/");
    });

    test("can't reach private addresses or files, directly or through a page", async () => {
        const { call, sessions } = setup();
        for (const url of [`http://127.0.0.1:${site.port}/secret`, "http://private.test/secret", "http://shop.test/to-private"]) {
            expect((await call("browserNavigate", { url })).error).toContain("was blocked");
        }
        expect((await call("browserNavigate", { url: "http://shop.test/to-file" })).error).toBeDefined();
        expect(() => call("browserNavigate", { url: "file:///etc/passwd" })).toThrow();

        const { session } = await call("browserNavigate", { url: "http://shop.test/embeds-private" });
        expect((await call("browserSnapshot", { session })).text).toContain("rejected,rejected,rejected,rejected undefined");
        expect(requests.filter((request) => request.includes("/secret"))).toEqual([]);
        expect(sessions.list()).toHaveLength(1);
    });

    test("keeps sessions apart and closes the oldest one at the limit", async () => {
        const { call, sessions } = setup();
        const first = await call("browserNavigate", { url: "http://shop.test/cookie", isolated: true });
        expect((await call("browserNavigate", { session: first.session, url: "http://shop.test/cookie" })).text).toContain("a=1");
        const second = await call("browserNavigate", { url: "http://shop.test/cookie", isolated: true });
        expect(second.text).toContain("null");

        await call("browserNavigate", { url: "http://shop.test/cookie", isolated: true });
        expect(sessions.list()).toHaveLength(2);
        expect((await call("browserSnapshot", { session: first.session })).error).toContain("no open browser session");
    });

    test("tells the chat only about its own sessions, not a background task's", async () => {
        const { browser, call, sessions } = setup();
        const task = createBrowserTools({ sessions, sendScreenshot: async () => {} });
        const { session } = await call("browserNavigate", { url: "http://shop.test/", isolated: true });
        expect(browser.describeSessions()).toContain(session!);
        expect(task.describeSessions()).toBe("");
    });

    test("closes idle sessions and ones the owner stops", async () => {
        const { call, sessions } = setup({ limits: { idleMs: 1_000 } });
        await call("browserNavigate", { url: "http://shop.test/", isolated: true });
        await Bun.sleep(1_500);
        expect(sessions.list()).toEqual([]);

        const controller = new AbortController();
        const running = sessions.use(undefined, controller.signal, () => {
            controller.abort();
            return new Promise(() => {});
        });
        expect(running).rejects.toThrow("The owner stopped this.");
        await running.catch(() => {});
        expect(sessions.list()).toEqual([]);
    });

    test("splits long pages and sends screenshots to the owner", async () => {
        const { call, open, screenshots } = setup();
        const { session, text, nextOffset } = await open("http://shop.test/long");
        expect(text).not.toContain("Paragraph 1499");
        expect(text.length).toBe(nextOffset!);
        expect((await call("browserSnapshot", { session, offset: nextOffset })).text).not.toContain("Paragraph 0\n");

        await call("browserScreenshot", { session });
        expect(screenshots[0]!.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    });

    describe("the main browser", () => {
        test("is the default, and keeps cookies and tabs after it shuts down", async () => {
            const { call, sessions } = setup();
            await call("browserNavigate", { url: "http://shop.test/cookie" });
            const second = await call("browserNavigate", { url: "http://shop.test/next", newTab: true });
            expect(second.session).toBe("main");
            await sessions.close("main");
            expect(sessions.list()).toEqual([]);

            const { untrustedTabs } = await call("browserTabs", {});
            expect(untrustedTabs).toEqual([
                { tab: "t1", url: "http://shop.test/cookie", title: "" },
                { tab: "t2", url: "http://shop.test/next", title: "Test", current: true },
            ]);
            // The restored tab sent the cookie that the first visit set.
            expect((await call("browserTabs", { action: "switch", tab: "t1" })).text).toContain("a=1");
        });

        test("asks before leaving a site it has cookies for, but not within it", async () => {
            const { call } = setup();
            expect((await call("browserNavigate", { url: "http://plain.test/" })).summary).toBeUndefined();
            // No cookies on plain.test, so leaving it is like a new tab.
            expect((await call("browserNavigate", { url: "http://shop.test/cookie" })).summary).toBeUndefined();
            expect((await call("browserNavigate", { url: "http://www.shop.test/next" })).summary).toBeUndefined();
            expect((await call("browserNavigate", { url: "http://shop.test/next" })).summary).toBeUndefined();
            const left = await call("browserNavigate", { url: "http://other.test/?q=1" });
            expect(left.summary).toContain("Leave shop.test");
            expect(left.summary).toContain("http://other.test/?q=1");
        });

        test("keeps asking only about what could commit the owner, also after a password", async () => {
            const { call } = setup();
            const shop = await call("browserNavigate", { url: "http://shop.test/shop" });
            const ref = (name: string) => shop.text.match(new RegExp(`"${name}".*?\\[ref=(\\w+)\\]`))![1]!;
            expect((await call("browserFill", { fields: [{ ref: ref("Password"), text: "DUMMY-pass" }] })).summary).toContain("not shown");
            expect((await call("browserClick", { ref: ref("Next page") })).summary).toBeUndefined();
        });

        test("presses keys, and Enter only searches without asking", async () => {
            const { call } = setup();
            const shop = await call("browserNavigate", { url: "http://shop.test/shop" });
            const ref = (name: string) => shop.text.match(new RegExp(`"${name}".*?\\[ref=(\\w+)\\]`))![1]!;
            expect((await call("browserPressKey", { key: "Escape" })).summary).toBeUndefined();
            expect((await call("browserPressKey", { key: "Enter" })).error).toContain("Give the ref");
            expect((await call("browserPressKey", { key: "Enter", ref: ref("Note") })).summary).toContain("Press Enter in \"Note");

            const again = await call("browserNavigate", { url: "http://shop.test/shop" });
            const search = await call("browserFill", { fields: [{ ref: again.text.match(/"Search" \[ref=(\w+)\]/)![1], text: "brie" }], typeSlowly: true });
            expect(search.summary).toBeUndefined();
            // Refs only hold for the latest snapshot.
            const found = await call("browserPressKey", { key: "Enter", ref: search.text.match(/"Search".*?\[ref=(\w+)\]/)![1] });
            expect(found).toMatchObject({ summary: undefined, untrustedPage: { url: "http://shop.test/results?q=brie" } });
            expect((await call("browserHistory", { action: "back" })).untrustedPage?.url).toBe("http://shop.test/shop");
        });

        test("follows a link into a new tab, and switches and closes tabs", async () => {
            const { call } = setup();
            const start = await call("browserNavigate", { url: "http://shop.test/tabs" });
            const link = start.text.match(/"In a new tab" \[ref=(\w+)\]/)![1];
            expect(await call("browserClick", { ref: link })).toMatchObject({ tab: "t2", untrustedPage: { url: "http://shop.test/next" } });
            expect((await call("browserTabs", { action: "switch", tab: "t1" })).untrustedPage?.url).toBe("http://shop.test/tabs");
            expect((await call("browserTabs", { action: "close", tab: "t1" })).untrustedTabs).toEqual([
                { tab: "t2", url: "http://shop.test/next", title: "Test", current: true },
            ]);
            expect((await call("browserTabs", { action: "close", tab: "t2" })).error).toContain("only tab");
        });

        test("lets the assistant look at a screenshot itself", async () => {
            const { browser, call } = setup({}, async (image) => ({ image: image.toString("base64") }));
            await call("browserNavigate", { url: "http://shop.test/" });
            const { image } = await call("browserScreenshot", { look: true });
            expect(Buffer.from(image!, "base64").subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
            const output = await browser.tools.browserScreenshot.toModelOutput!({ toolCallId: "look", input: { session: "main", look: true }, output: { session: "main", image: image! } });
            expect(output).toMatchObject({ type: "content", value: [{ type: "text" }, { type: "image-data", mediaType: "image/jpeg" }] });
        });
    });
});
