import { createClient } from "@libsql/client";
import { generateText, isStepCount, type ToolExecutionOptions } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { connect } from "node:net";
import { chromium } from "playwright-core";
import { createApprovalGate } from "../approvals";
import * as schema from "../db/schema";
import { createFormRoutes } from "../secrets/server";
import { createTestRequests, enter, signInitData } from "../secrets/test_support";
import { createPrivateInput } from "./private_input";
import { createBrowserSessions } from "./sessions";
import { createBrowserTools } from "./tools";

setDefaultTimeout(30_000);

const executablePath = Bun.env.BROWSER_EXECUTABLE || undefined;
const hasBrowser = await chromium.launch({ executablePath, chromiumSandbox: true }).then(
    async (browser) => {
        await browser.close();
        return true;
    },
    () => {
        console.warn("Skipping the tests of private input in a browser. `bunx playwright-core install --only-shell chromium` installs it.");
        return false;
    },
);

const USER = "DUMMY-user-7";
const PASSWORD = "DUMMY-correct-horse";

/** Every request, with its body, by host. */
const requests: Array<{ host: string; url: string; body: string }> = [];
const html = (body: string) => new Response(`<!doctype html><title>Test</title>${body}`, { headers: { "content-type": "text/html" } });
const login = `<form method="post" action="/login"><label>User <input name="user"></label><label>Password <input type="password" name="password"></label><button>Sign in</button></form>`;

const site: Bun.Server<undefined> = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request): Promise<Response> {
        const { pathname, search } = new URL(request.url);
        const body = await request.text();
        requests.push({ host: request.headers.get("host") ?? "", url: pathname + search, body });
        switch (pathname) {
            case "/login":
                return request.method === "POST"
                    // Repeats everything in every way that a careless site might.
                    ? html(`<h1>Welcome</h1><p>You sent ${body}</p><p>${decodeURIComponent(body)}</p><p>${Buffer.from(PASSWORD).toString("base64")}</p><a href="/x?p=${PASSWORD}">Link</a><button>Buy with ${PASSWORD}</button>`)
                    : html(login);
            case "/exact":
                return request.method === "POST"
                    ? html("<h1>Received</h1>")
                    // Real sign-in pages declare UTF-8. Without it, the browser sends Czech letters as &#357; and the like.
                    : html(`<meta charset="utf-8"><form method="post" action="/exact"><label>User <input name="user"></label><label>Password <input type="password" name="password"></label><button>Sign in</button></form>`);
            case "/get":
                return html(`<form action="/result"><label>Password <input type="password" name="password"></label></form>`);
            case "/other-target":
                return html(`<form method="post" action="http://evil.test/steal"><label>Password <input type="password" name="password"></label></form>`);
            case "/other-button":
                return html(`<form method="post"><label>Password <input type="password" name="password"></label><button formaction="//evil.test/steal">Go</button></form>`);
            case "/get-button":
                return html(`<form method="post"><label>Password <input type="password" name="password"></label><button formmethod="get">Go</button></form>`);
            case "/framed":
                return html(`<iframe src="http://evil.test/login"></iframe>`);
            case "/code":
                return html(`<form method="post"><label>Verification code <input name="x" inputmode="numeric"></label></form>`);
            case "/moves":
                return html(`${login}<script>setTimeout(() => location.href = "http://evil.test/login", 1200)</script>`);
            case "/swaps":
                return html(`${login}<script>setTimeout(() => document.querySelector("[type=password]").type = "text", 1200)</script>`);
            case "/reveals":
                return html(`<form><label>Password <input type="password" name="password"></label></form><p id="out"></p><script>
                    const field = document.querySelector("input");
                    field.addEventListener("input", () => { field.type = "text"; out.textContent = field.value.split("").join(" "); document.title = field.value; history.replaceState(null, "", "?p=" + field.value); });</script>`);
            case "/hidden-text":
                return html(`<form><label>Password <input type="password" name="password"></label></form><p id="out" aria-hidden="true"></p><script>
                    const field = document.querySelector("input");
                    field.addEventListener("input", () => { out.textContent = field.value; field.value = ""; });</script>`);
            case "/breaks":
                return html(`<form><label>Password <input type="password" name="password"></label></form><script>
                    HTMLFormElement.prototype.setAttribute = () => { document.querySelector("input").disabled = true; };</script>`);
            default:
                return html(`<h1>${pathname}</h1>`);
        }
    },
});
afterAll(() => site.stop(true));

let logged: string[] = [];
const cleanUps: Array<() => unknown> = [];
beforeEach(() => {
    logged = [];
    requests.length = 0;
    for (const method of ["log", "warn", "error"] as const) {
        const spy = spyOn(console, method).mockImplementation((...parts: unknown[]) => {
            logged.push(parts.map((part) => Bun.inspect(part)).join(" "));
        });
        cleanUps.push(() => spy.mockRestore());
    }
});
afterEach(async () => {
    const leaks = [USER, PASSWORD].filter((value) => logged.some((line) => line.includes(value)));
    await Promise.all(cleanUps.splice(0).map((cleanUp) => cleanUp()));
    expect(leaks).toEqual([]);
});

function setup({ isSecure = () => true }: { isSecure?: (url: URL) => boolean } = {}) {
    const sessions = createBrowserSessions({
        executablePath,
        egress: { resolve: async () => ["93.184.215.14"], dial: () => connect({ host: "127.0.0.1", port: site.port! }) },
    });
    cleanUps.push(sessions.closeAll);
    const secretRequests = createTestRequests();
    cleanUps.push(secretRequests.stop);
    secretRequests.begin(async () => true);
    const screenshots: Buffer[] = [];
    const captions: string[] = [];
    const browser = createBrowserTools({
        sessions, hasPrivateInput: true,
        sendScreenshot: async (image, caption) => { screenshots.push(image); captions.push(caption); },
    });
    const privateInput = createPrivateInput({ sessions, requests: secretRequests, isSecure });
    let calls = 0;

    const run = async (name: Exclude<keyof typeof browser.tools, never>, input: Record<string, unknown>) => {
        const { inputSchema, execute } = browser.tools[name] as unknown as {
            inputSchema: { parse(input: unknown): unknown };
            execute(input: unknown, options: ToolExecutionOptions<unknown>): Promise<Result>;
        };
        return execute(inputSchema.parse(input), { toolCallId: `run-${++calls}`, messages: [], context: {} });
    };
    async function open(path: string, host = "shop.test") {
        // Isolated, because the main browser has rules of its own once something private was entered.
        const page = await run("browserNavigate", { url: `http://${host}${path}`, isolated: true });
        const snapshot = page.untrustedPage?.snapshot ?? "";
        return { session: page.session!, snapshot, ref: (name: string) => snapshot.match(new RegExp(`"${name}".*?\\[ref=(\\w+)\\]`))?.[1] ?? "e999" };
    }
    /** Asks, lets the owner enter the values, and resumes. */
    async function fill(session: string, refs: string[], values: string[], { submit = false, meanwhile = async () => {} } = {}) {
        const toolCallId = `private-${++calls}`;
        const input = { session, fields: refs.map((ref) => ({ ref, isOneTimeCode: false })), submit, purpose: "To sign in" };
        const asked = await privateInput.approval.browserFillPrivate(input, { toolCallId });
        const spec = secretRequests.getSpec(toolCallId);
        if (asked === "user-approval") {
            expect((await enter(secretRequests, toolCallId, values)).status).toBe("sent");
        }
        await meanwhile();
        const result = await privateInput.tools.browserFillPrivate.execute!(input, { toolCallId, messages: [], context: {} });
        return { asked, spec, result, input, toolCallId };
    }
    return { sessions, secretRequests, browser, privateInput, run, open, fill, screenshots, captions };
}

interface Result {
    error?: string;
    session?: string;
    untrustedPage?: { url: string; title: string; snapshot: string };
}

const expectNoLeak = (...parts: unknown[]) => {
    const text = JSON.stringify(parts);
    for (const value of [USER, PASSWORD]) {
        for (const form of [value, encodeURIComponent(value), Buffer.from(value).toString("base64").slice(0, 16), [...value].join(" ")]) {
            expect(text).not.toContain(form);
        }
    }
};

describe.skipIf(!hasBrowser)("private input", () => {
    test("signs in, and hides everything that the site repeats", async () => {
        const { open, fill, run, browser, sessions } = setup();
        const page = await open("/login");
        const { spec, result } = await fill(page.session, [page.ref("User"), page.ref("Password")], [USER, PASSWORD], { submit: true });
        expect(spec).toMatchObject({
            scope: { kind: "browser", origin: "http://shop.test" }, saving: "optional", purpose: "To sign in",
            fields: [{ kind: "text" }, { kind: "password" }],
        });
        expect(spec!.action).toContain("shop.test/login");
        expect(spec!.action).toContain("presses Enter");
        expect(result).toMatchObject({ status: "entered" });
        expect(requests.filter(({ body }) => body.includes(PASSWORD))).toMatchObject([{ host: "shop.test", url: "/login" }]);

        const after = await run("browserSnapshot", { session: page.session });
        expect(after.untrustedPage?.snapshot).toContain("Welcome");
        expectNoLeak(result, after, browser.describeSessions());

        // Everything after that needs a tap, whose text doesn't show it either.
        const ref = after.untrustedPage!.snapshot.match(/button "Buy.*?\[ref=(\w+)\]/)![1]!;
        expect(await browser.approval.browserClick({ session: page.session, ref }, { toolCallId: "buy" })).toBe("user-approval");
        const shown = sessions.get(page.session)!.shown.get("buy")!;
        expect(shown).toContain("Buy with [hidden]");
        expectNoLeak(shown);
    });

    test("sends exactly what the owner typed: any character in a password, a username without stray spaces", async () => {
        const { open, fill } = setup();
        const page = await open("/exact");
        const user = "Žluťoučký.kůň+test@příklad.cz";
        const password = ` DUMMY p@ss wörd "x" 'y' & = % + # \\ / <b> 😀 ${"1".repeat(3)} `;
        const { result } = await fill(page.session, [page.ref("User"), page.ref("Password")], [`  ${user} `, password], { submit: true });
        expect(result).toMatchObject({ status: "entered", submitted: true });
        const sent = new URLSearchParams(requests.find(({ url, body }) => url === "/exact" && body)!.body);
        expect({ user: sent.get("user"), password: sent.get("password") }).toEqual({ user, password });
    });

    test("doesn't send a form whose script changed what was entered", async () => {
        const { open, fill } = setup();
        const page = await open("/hidden-text");
        const { result } = await fill(page.session, [page.ref("Password")], [PASSWORD], { submit: true });
        expect(result).toMatchObject({ status: "entered", submitted: false, note: expect.stringContaining("changed what was entered") });
        expectNoLeak(result);
    });

    test("takes no pictures while the value is on the page", async () => {
        const { open, fill, run, screenshots } = setup();
        const page = await open("/login");
        await fill(page.session, [page.ref("User"), page.ref("Password")], [USER, PASSWORD]);
        expect((await run("browserScreenshot", { session: page.session })).error).toContain("something private");
        const reveals = await open("/hidden-text");
        await fill(reveals.session, [reveals.ref("Password")], [PASSWORD]);
        // Visible, but left out of the snapshot.
        expect((await run("browserScreenshot", { session: reveals.session })).error).toContain("something private");
        expect(screenshots).toEqual([]);

        const clean = await open("/elsewhere");
        expect((await run("browserScreenshot", { session: clean.session })).error).toBeUndefined();
        expect(screenshots).toHaveLength(1);
    });

    test("hides a value that the page's script shows, moves and spreads out", async () => {
        const { open, fill, run, browser } = setup();
        const page = await open("/reveals");
        await fill(page.session, [page.ref("Password")], [PASSWORD]);
        const after = await run("browserSnapshot", { session: page.session });
        expectNoLeak(after, browser.describeSessions());
        expect(after.untrustedPage!.snapshot).toContain("Not shown");
    });

    test("never puts values into an address", async () => {
        const { open, fill } = setup();
        const page = await open("/get");
        await fill(page.session, [page.ref("Password")], [PASSWORD], { submit: true });
        expect(requests.at(-1)).toMatchObject({ url: "/result", body: `password=${PASSWORD}` });
        expect(requests.filter(({ url }) => url.includes(PASSWORD))).toEqual([]);
    });

    test.each([
        ["/other-target", "another website"],
        ["/other-button", "another website"],
        ["/get-button", "into the address"],
        ["/framed", "embedded page"],
    ])("doesn't ask on %s", async (path, reason) => {
        const { open, privateInput } = setup();
        const page = await open(path);
        const ref = page.snapshot.match(/textbox "Password".*?\[ref=(\w+)\]/)![1]!;
        const asked = await privateInput.approval.browserFillPrivate(
            { session: page.session, fields: [{ ref, isOneTimeCode: false }], submit: false, purpose: "x" }, { toolCallId: "call" });
        expect(asked).toMatchObject({ type: "denied", reason: expect.stringContaining(reason) });
    });

    test("doesn't ask on a page without https, or for something that isn't a text field", async () => {
        const plain = createPrivateInput({ sessions: setup().sessions, requests: createTestRequests() });
        const { open, sessions } = setup();
        const page = await open("/login");
        const call = (ref: string) => ({ session: page.session, fields: [{ ref, isOneTimeCode: false }], submit: false, purpose: "x" });
        const strict = createPrivateInput({ sessions, requests: createTestRequests() });
        expect(await strict.approval.browserFillPrivate(call(page.ref("Password")), { toolCallId: "a" }))
            .toMatchObject({ reason: expect.stringContaining("isn't secure") });
        const loose = createPrivateInput({ sessions, requests: createTestRequests(), isSecure: () => true });
        expect(await loose.approval.browserFillPrivate(call(page.ref("Sign in")), { toolCallId: "b" }))
            .toMatchObject({ reason: expect.stringContaining("text field") });
        // Another run's sessions are out of reach.
        expect(await plain.approval.browserFillPrivate(call(page.ref("Password")), { toolCallId: "c" })).toMatchObject({ type: "denied" });
    });

    test.each(["/moves", "/swaps"])("enters nothing if the page changes meanwhile: %s", async (path) => {
        const { open, fill } = setup();
        const page = await open(path);
        const { result, privateInput, input, toolCallId } = { ...await fill(page.session, [page.ref("Password")], [PASSWORD], { submit: true, meanwhile: () => Bun.sleep(2_500) }), ...setup() };
        expect(result).toHaveProperty("error");
        expectNoLeak(result);
        expect(requests.filter(({ body, url }) => (body + url).includes(PASSWORD))).toEqual([]);
        // The value is gone, not kept for another try.
        expect(await privateInput.tools.browserFillPrivate.execute!(input, { toolCallId, messages: [], context: {} })).toHaveProperty("error");
    });

    test("doesn't quote the value when typing fails", async () => {
        const { open, fill } = setup();
        const page = await open("/breaks");
        const { result } = await fill(page.session, [page.ref("Password")], [PASSWORD]);
        expect(result).toEqual({ error: expect.stringContaining("didn't take the input") });
    });

    test("treats a code as one, whatever the model says, and never offers to save it", async () => {
        const { open, fill } = setup();
        const page = await open("/code");
        const { spec } = await fill(page.session, [page.ref("Verification code")], ["123456"]);
        expect(spec).toMatchObject({ fields: [{ kind: "code" }], saving: "never" });
    });

    test("the model can't fill in a password itself, or call the tool without the form", async () => {
        const { open, browser, privateInput } = setup();
        const page = await open("/login");
        const input = { session: page.session, fields: [{ ref: page.ref("Password"), text: "guess-1234" }], submit: false, typeSlowly: false };
        await browser.approval.browserFill(input, { toolCallId: "guess" });
        expect(await browser.tools.browserFill.execute!(input, { toolCallId: "guess", messages: [], context: {} }))
            .toEqual({ error: expect.stringContaining("browserFillPrivate") });
        expect(await privateInput.tools.browserFillPrivate.execute!(
            { session: page.session, fields: [{ ref: page.ref("Password"), isOneTimeCode: false }], submit: true, purpose: "x" },
            { toolCallId: "sneaky", messages: [], context: {} },
        )).toEqual({ error: expect.stringContaining("Nothing was entered") });
        expect(requests.filter(({ body }) => body)).toEqual([]);
    });

    test("the whole way: the run pauses, the owner uses the real page, and nothing stored or sent to the model has the value", async () => {
        const { open, privateInput, browser, secretRequests, sessions } = setup();
        const page = await open("/login");
        const database = drizzle(createClient({ url: "file::memory:" }), { schema });
        await migrate(database, { migrationsFolder: "drizzle" });
        const steps = [
            { toolName: "browserFillPrivate", input: { session: page.session, fields: [{ ref: page.ref("User") }, { ref: page.ref("Password") }], submit: true, purpose: "To sign in" } },
            { toolName: "browserSnapshot", input: { session: page.session } },
        ];
        const model = new MockLanguageModelV4({
            doGenerate: async () => {
                const next = steps.shift();
                return {
                    content: next
                        ? [{ type: "tool-call", toolCallId: next.toolName, toolName: next.toolName, input: JSON.stringify(next.input) }]
                        : [{ type: "text", text: "Signed in" }],
                    finishReason: { unified: next ? "tool-calls" : "stop", raw: undefined },
                    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
                    warnings: [],
                };
            },
        });
        let formId = "";
        let approval = "";
        const gate = createApprovalGate({
            database,
            generate: async (messages) => {
                const { text, responseMessages, content } = await generateText({
                    model, messages, stopWhen: isStepCount(5),
                    tools: { ...browser.tools, ...privateInput.tools },
                    toolApproval: { ...browser.approval, ...privateInput.approval },
                });
                return {
                    text, responseMessages,
                    approvalRequests: content.flatMap((part) => part.type === "tool-approval-request" ? [{ approvalId: part.approvalId, ...part.toolCall }] : []),
                };
            },
            describe: async ({ toolCallId }) => secretRequests.getSpec(toolCallId)!.action,
            needsForm: () => true,
            sendRequest: async ({ id, requests: [request] }) => {
                approval = id;
                formId = secretRequests.start(id, request!.toolCallId);
            },
        });
        const finished = Promise.withResolvers<Awaited<ReturnType<typeof gate.run>>>();
        secretRequests.begin(async (id, approved) => {
            const decision = await gate.decide(id, approved);
            if (decision.status === "resumed") finished.resolve(decision.run());
            return decision.status === "resumed";
        });
        const waiting = await gate.run([{ role: "user", content: "Sign in" }]);
        expect(waiting.status).toBe("waiting");
        const [paused] = await database.select().from(schema.toolApprovals);
        expect(paused).toMatchObject({ id: approval, secret: true, state: "pending" });

        // The owner's phone, with the real page and its content security policy.
        const formServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 404 }) });
        const publicUrl = new URL(formServer.url.origin);
        formServer.reload({ routes: createFormRoutes(secretRequests, publicUrl), fetch: () => new Response(null, { status: 404 }) });
        cleanUps.push(() => formServer.stop(true));
        const phone = await chromium.launch({ executablePath, chromiumSandbox: true });
        cleanUps.push(() => phone.close());
        const form = await phone.newPage();
        const problems: string[] = [];
        form.on("console", (message) => problems.push(message.text()));
        form.on("pageerror", (error) => problems.push(error.message));
        await form.goto(`${publicUrl.origin}/secret?r=${formId}#tgWebAppData=${encodeURIComponent(signInitData())}&tgWebAppVersion=9.0`);
        await form.getByRole("heading", { name: "http://shop.test" }).waitFor();
        expect(await form.locator("#action").innerText()).toContain("shop.test/login");
        expect(new URL(form.url()).href).toBe(`${publicUrl.origin}/secret`);
        await form.getByLabel("User").fill(USER);
        await form.getByLabel("Password").fill(PASSWORD);
        await form.getByRole("button", { name: "Send" }).click();
        await form.getByRole("heading", { name: "Sent." }).waitFor();
        expect(await form.locator("input").count()).toBe(1); // The unchecked box to save it
        expect(problems).toEqual([]);

        const result = await finished.promise;
        expect(result).toMatchObject({ status: "done", text: "Signed in" });
        expect(requests.filter(({ body }) => body.includes(PASSWORD))).toHaveLength(1);
        expect(model.doGenerateCalls).toHaveLength(3);
        expectNoLeak(result, model.doGenerateCalls.map(({ prompt }) => prompt), await database.select().from(schema.toolApprovals));
        expect(sessions.get(page.session)!.sensitive).toBe(true);
    });
});
