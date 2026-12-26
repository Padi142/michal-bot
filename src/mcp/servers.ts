import { extractWWWAuthenticateParams, type FetchLike } from "@modelcontextprotocol/client";
import { tool } from "ai";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { ToolCallRequest } from "../approvals";
import type { Database } from "../db/client";
import { mcpServers } from "../db/schema";
import { normalizeHosts } from "../egress/grants";
import { createQueue } from "../queue";
import { createRedactor } from "../secrets/redactor";
import { mcpScope, type SavedSecrets } from "../secrets/saved";
import type { ReadMcpTool } from "../watch_probes";
import {
    callTool,
    describeLink,
    findServer,
    McpError,
    parseLink,
    PATH_KEY,
    type Access,
    type Endpoint,
    type McpTool,
} from "./connection";
import type { Launched, Sandboxes, SandboxSpec } from "./sandbox/sandboxes";
import { completeSignIn, renewSignIn, SIGN_IN_EXPIRY_MS, SignInRequired, startSignIn, type SignIn } from "./sign_in";
import { createVault } from "./vault";

/** In characters, about 10,000 tokens. Servers with more to say are described more briefly. */
const MAX_DEFINITIONS_LENGTH = 40_000;
const SHORT_DESCRIPTION_LENGTH = 200;
/** Per server, in the instructions of every run. */
const MAX_LISTED_TOOLS = 60;
const MAX_NAME_LENGTH = 64;
/** For results that code reads instead of the model. */
const MAX_READ_LENGTH = 1_000_000;
/** Replacing something shorter, such as the 1 in "?v=1", would only garble texts. */
const MIN_KEY_LENGTH = 8;

type Server = typeof mcpServers.$inferSelect;

/** What the database only stores encrypted. */
interface Secrets {
    /** As the owner gave it. It can contain a key. */
    link: string;
    /** Missing until the first successful connection. */
    endpoint?: Endpoint;
    /** Carries an API token. */
    headers?: Record<string, string>;
    signIn?: SignIn;
    /** The header of a key that the owner entered on the form. The key itself is with the other saved secrets. */
    savedKeyHeader?: string;
    /**
     * For a server that runs in a sandbox: which one, and how to set it up again. Its `link` is then its
     * repository or `sandbox:<name>`, and `endpoint` and `headers` lead to its bridge.
     */
    sandbox?: { id: string; spec: SandboxSpec };
}

const manageInput = z.object({
    action: z.enum(["add", "run", "refresh", "list", "read", "remove", "trust", "untrust", "home"]).describe(
        "'add' connects the server behind a link. 'run' installs a server that has no hosted version and runs it in a cloud sandbox. "
        + "'refresh' connects a known server again, to update its tools or to send the owner a new sign-in link; for a sandboxed one it restarts it. "
        + "'read' returns what its tools do and the arguments they take. 'trust' lets its tools run without asking the owner, only when they want that; 'untrust' undoes it. "
        + "'home' sends a sandboxed server's web traffic out through the owner's home internet connection, for sites that block the sandbox.",
    ),
    link: z.string().optional().describe("Required for 'add'. The complete link as the owner gave it, including any key in it."),
    token: z.string().optional().describe("For 'add', only if the owner already sent you an API token for the server. Never ask for one; use connectMcpWithKey instead."),
    header: z.string().regex(/^[\w-]+$/).optional().describe("For 'add' with a token, if the service wants it in a header of its own, such as X-API-Key. The token is then sent exactly as given. By default it is sent as 'Authorization: Bearer'."),
    server: z.string().optional().describe("The name of the server. Required for everything except 'add', 'run' and 'list'. For 'run', a short name for the new one."),
    repo: z.string().optional().describe("For 'run', the server's git repository if it is installed from one. It is cloned into the working directory."),
    install: z.string().optional().describe("For 'run', the shell command that installs or builds the server, from its README."),
    start: z.string().optional().describe("Required for 'run'. The shell command that starts the server over stdio, such as 'node dist/index.js' or 'npx -y some-mcp-server'."),
    env: z.record(z.string(), z.string()).optional().describe("For 'run', settings the server reads from its environment. Keys only if the owner gave them to you."),
    hosts: z.array(z.string()).optional().describe("For 'run' and 'home', the domains the server may reach through the owner's home connection, each with its subdomains, such as alza.cz. For 'home', an empty list turns it off."),
    proxyEnv: z.array(z.string().regex(/^[A-Za-z_][\w]*$/)).optional().describe("With hosts, the server's own proxy variables if its README names any, such as ALZA_PROXY_URL. HTTPS_PROXY and HTTP_PROXY are always set, and names like *_PROXY_URL in its files are found by themselves, but browsers ignore HTTPS_PROXY, so name any others."),
    tools: z.array(z.string()).optional().describe("For 'read', the names of the tools you need. Leave it out for all of them."),
});

const useInput = z.object({
    server: z.string().describe("The name of the server, as listed in your instructions."),
    tool: z.string().describe("The name of the tool."),
    arguments: z.record(z.string(), z.unknown()).default({}).describe("The tool's arguments. They must match its input schema."),
});

type ManageInput = z.infer<typeof manageInput>;
type UseInput = z.input<typeof useInput>;

/** Servers choose the names of their tools, and these end up in the instructions, so keep them plain and short. */
const cleanName = (name: string) => name.replace(/[^\w.\-/]+/g, "_").slice(0, MAX_NAME_LENGTH);

/** Names a server after its address, so that it can't pass itself off as another one. */
function chooseName({ hostname }: URL, taken: string[]): string {
    const labels = hostname.split(".");
    const telling = labels.slice(0, -1).filter((label) => !["www", "api", "mcp"].includes(label));
    const isAddress = /^[\d.]+$|:/.test(hostname);
    const name = (isAddress || telling.length === 0 ? labels : telling).join("-").replace(/[^\w-]+/g, "") || "server";
    let unique = name;
    for (let number = 2; taken.includes(unique); number += 1) {
        unique = `${name}-${number}`;
    }
    return unique;
}

/** Describes tools to the model in as much detail as fits. */
function describeTools(tools: McpTool[]) {
    const detailed = tools.map(({ name, description, inputSchema }) => ({ name: cleanName(name), description, inputSchema }));
    if (JSON.stringify(detailed).length <= MAX_DEFINITIONS_LENGTH) {
        return { tools: detailed };
    }
    const note = "These are too many to show in full. Use 'read' with the names of the tools you need to see their arguments.";
    const brief = detailed.map(({ name, description }) => ({ name, description: description?.slice(0, SHORT_DESCRIPTION_LENGTH) }));
    return JSON.stringify(brief).length <= MAX_DEFINITIONS_LENGTH
        ? { note, tools: brief }
        : { note, tools: brief.map(({ name }) => name) };
}

/** The parts of a link that could be a key. */
function findKeys({ search, searchParams, password, pathname }: URL): string[] {
    return [search.slice(1), ...searchParams.values(), password, ...pathname.match(PATH_KEY) ?? []]
        .filter((key) => key.length >= MIN_KEY_LENGTH);
}

/** Everything in a server's secrets that must not show up in a text, longest first. */
function listCredentials({ link, headers = {}, signIn, sandbox }: Secrets): string[] {
    return [
        ...findKeys(new URL(link)),
        ...Object.values(sandbox?.spec.env ?? {}),
        ...Object.values(headers).map((value) => value.replace(/^Bearer /, "")),
        signIn?.tokens?.access_token,
        signIn?.tokens?.refresh_token,
        signIn?.client?.client_secret,
    ].filter((value) => value !== undefined).filter(({ length }) => length >= MIN_KEY_LENGTH).sort((a, b) => b.length - a.length);
}

/** For errors that nobody expected. Their message can contain a link with a key, so only their kind is logged. */
function explainError(error: unknown): string {
    if (error instanceof McpError) {
        return error.message;
    }
    const kind = error instanceof Error ? error.name : typeof error;
    console.error("Unexpected error with an MCP server:", kind);
    return `Something unexpected went wrong (${kind}).`;
}

const approvalReason = "Before this I read text from someone else, so check that this is what you want.";

interface McpServersOptions {
    database: Database;
    /** Protects the saved credentials. With another token, the owner has to connect the servers again. */
    botToken: string;
    /** Where browsers go after a sign-in. */
    redirectUrl: string;
    /** Whether that address belongs to the bot. If not, the owner has to paste it into the chat. */
    redirectLoads: boolean;
    sendSignInLink(text: string, link: string): Promise<unknown>;
    /** Replaces a credential in the stored conversation. */
    redactHistory(secret: string, replacement: string): Promise<unknown>;
    /** Keeps keys that were entered on the form. */
    savedSecrets?: SavedSecrets;
    /** Runs servers that have no hosted version. Without them, 'run' explains that it isn't available. */
    sandboxes?: Sandboxes;
    fetch?: FetchLike;
    now?: () => Date;
}

const toHeaders = (header: string, key: string) =>
    ({ [header]: header.toLowerCase() === "authorization" ? `Bearer ${key}` : key });

/** The owner's MCP servers: the tools to manage and use them, with their approval rules and descriptions. */
export function createMcpServers({
    database,
    botToken,
    redirectUrl,
    redirectLoads,
    sendSignInLink,
    redactHistory,
    savedSecrets,
    sandboxes,
    fetch = globalThis.fetch,
    now = () => new Date(),
}: McpServersOptions) {
    const vault = createVault<Secrets>(botToken);
    // Connecting the same link twice at once would save it twice.
    const connectInTurn = createQueue();
    // A refresh token often works only once, so two calls must never spend the same one.
    const changeInTurn = createQueue();

    const list = () => database.select().from(mcpServers).orderBy(asc(mcpServers.id));

    /** Finds a server by name. Throws with the names there are, so the model can correct itself. */
    async function find(name: string | undefined): Promise<Server> {
        const servers = await list();
        const server = servers.find((candidate) => candidate.name === name?.trim().toLowerCase());
        if (!server) {
            const names = servers.map((candidate) => candidate.name).join(", ") || "none";
            throw new McpError(`No MCP server is called "${cleanName(name ?? "")}". Connected servers: ${names}.`);
        }
        return server;
    }

    function findTool({ name, tools }: Server, toolName: string): McpTool {
        const found = tools.find((candidate) => candidate.name === toolName || cleanName(candidate.name) === toolName);
        if (tools.length === 0) {
            throw new McpError(`${name} isn't connected yet. Use manageMcpServers with 'refresh' to try again.`);
        }
        if (!found) {
            throw new McpError(`${name} has no tool called "${cleanName(toolName)}". Its tools: ${tools.map((candidate) => cleanName(candidate.name)).join(", ")}.`);
        }
        return found;
    }

    async function openSecrets({ name, secrets }: Server): Promise<Secrets> {
        const opened = await vault.open(secrets);
        if (!opened) {
            throw new McpError(`The saved access to ${name} can't be read anymore, because the bot's Telegram token has changed. Ask the owner to send the link to that server again.`);
        }
        if (opened.savedKeyHeader) {
            const [key] = await savedSecrets?.open(mcpScope(new URL(opened.link), opened.savedKeyHeader)) ?? [];
            if (!key) {
                throw new McpError(`The key for ${name} was removed or can't be read anymore. Use connectMcpWithKey with its link to ask the owner for it again.`);
            }
            return { ...opened, headers: toHeaders(opened.savedKeyHeader, key) };
        }
        return opened;
    }

    async function toColumns(secrets: Secrets) {
        return {
            secrets: await vault.seal(secrets.savedKeyHeader ? { ...secrets, headers: undefined } : secrets),
            needsSignIn: secrets.signIn !== undefined && !secrets.signIn.tokens,
        };
    }

    /** Changes a server's secrets, always starting from the saved ones. */
    const changeSecrets = (id: number, change: (current: Secrets) => Secrets | Promise<Secrets>) => changeInTurn(async () => {
        const [server] = await database.select().from(mcpServers).where(eq(mcpServers.id, id));
        if (!server) {
            throw new McpError("This MCP server was removed in the meantime.");
        }
        const current = await openSecrets(server);
        const changed = await change(current);
        if (changed !== current) {
            await database.update(mcpServers).set(await toColumns(changed)).where(eq(mcpServers.id, id));
        }
        return changed;
    });

    /**
     * Signs requests in, and renews the sign-in when the server turns one down. Servers can repeat what they
     * were sent, so everything they say has to go through `hide`.
     */
    function createAccess(secrets: Secrets, id?: number): Access & { hide(text: string): string } {
        const redactor = createRedactor();
        redactor.add(...listCredentials(secrets));
        const { hide } = redactor;
        if (secrets.headers) {
            return { headers: secrets.headers, hide };
        }

        let accessToken = secrets.signIn?.tokens?.access_token;
        return {
            hide,
            auth: {
                token: async () => accessToken,
                async onUnauthorized({ response, serverUrl }) {
                    const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
                    const required = new SignInRequired({
                        serverUrl: serverUrl.href,
                        resourceMetadataUrl: resourceMetadataUrl?.href,
                        scope,
                    });
                    if (id === undefined || !accessToken) {
                        throw required;
                    }
                    // Not tied to this call: stopping it halfway could lose the new refresh token.
                    const renewed = await changeSecrets(id, async (current) =>
                        // Another call may have renewed it already.
                        current.signIn && current.signIn.tokens?.access_token === accessToken
                            ? { ...current, signIn: await renewSignIn(current.signIn, fetch) }
                            : current);
                    accessToken = renewed.signIn?.tokens?.access_token;
                    if (!accessToken) {
                        throw required;
                    }
                    redactor.add(...listCredentials(renewed));
                },
            },
        };
    }

    /** Connects to a server and does something with it, with errors that are safe to pass on. */
    async function access<T>(secrets: Secrets, id: number | undefined, use: (access: ReturnType<typeof createAccess>) => Promise<T>) {
        const created = createAccess(secrets, id);
        try {
            return await use(created);
        } catch (error) {
            throw error instanceof McpError && !(error instanceof SignInRequired)
                ? new McpError(created.hide(error.message))
                : error;
        }
    }

    async function save(server: Server | undefined, link: URL, secrets: Secrets, tools: McpTool[]): Promise<Server> {
        const [saved] = server
            ? await database.update(mcpServers).set({ tools }).where(eq(mcpServers.id, server.id)).returning()
            : await database.insert(mcpServers).values({
                name: chooseName(link, (await list()).map(({ name }) => name)),
                host: link.host,
                tools,
                ...await toColumns(secrets),
            }).returning();
        if (!saved) {
            throw new McpError("This MCP server was removed in the meantime.");
        }
        return saved;
    }

    /** Connects to a new or known server and saves its tools, or sends the owner a link to sign in first. */
    async function connect(secrets: Secrets, server: Server | undefined, abortSignal?: AbortSignal) {
        if (secrets.sandbox && server) {
            return restart(server, secrets, secrets.sandbox.spec, abortSignal);
        }
        const link = new URL(secrets.link);
        let request = secrets.signIn?.tokens ? undefined : secrets.signIn;
        if (!request) {
            try {
                const { endpoint, tools } = await access(secrets, server?.id, (granted) => findServer(link, granted, { fetch, abortSignal }));
                if (server) {
                    // The tokens can have been renewed meanwhile, so keep the saved ones.
                    await changeSecrets(server.id, (current) => ({
                        ...current,
                        endpoint,
                        headers: secrets.headers,
                        savedKeyHeader: secrets.savedKeyHeader,
                        signIn: secrets.signIn && current.signIn,
                    }));
                }
                const saved = await save(server, link, { ...secrets, endpoint }, tools);
                return { connected: true, server: saved.name, ...describeTools(tools) };
            } catch (error) {
                if (!(error instanceof SignInRequired)) {
                    throw error;
                }
                request = error.request;
            }
        }

        const started = await startSignIn(request, { redirectUrl, fetch, now: now() });
        if (server) {
            await changeSecrets(server.id, (current) => ({ ...current, signIn: started.signIn }));
        }
        const { name } = await save(server, link, { ...secrets, signIn: started.signIn }, server?.tools ?? []);
        await sendSignInLink(
            [
                `🔑 ${name} (${link.host}) needs you to sign in at ${started.link.host}.`,
                ...(redirectLoads ? [] : ["Your browser will then show a page that doesn't load. Copy its address and send it to me."]),
                `The link works for ${SIGN_IN_EXPIRY_MS / 60_000} minutes.`,
            ].join("\n\n"),
            started.link.href,
        );
        return {
            connected: false,
            server: name,
            note: "The owner just got a sign-in link in a separate message. The server is connected by itself once they have signed in, so don't try again until then.",
        };
    }

    /** Finds the server that a link belongs to, if it is known. */
    async function findByLink(link: URL): Promise<{ server: Server; secrets: Secrets } | undefined> {
        for (const server of await list()) {
            const secrets = await vault.open(server.secrets);
            if (secrets && [secrets.link, secrets.endpoint?.url].includes(link.href)) {
                return { server, secrets };
            }
            if (!secrets && server.host === link.host) {
                // Nobody can use this one anymore, and the owner is about to replace it.
                await database.delete(mcpServers).where(eq(mcpServers.id, server.id));
            }
        }
    }

    /** Takes the keys of a new server out of the stored conversation, which is plain text. */
    async function redactKeys(text: string, token = "") {
        const link = parseLink(text);
        const keys = findKeys(link);
        const replacements = [
            ...(keys.length > 0 ? [{ key: text, replacement: `[link to ${link.host}]` }] : []),
            ...[...keys, token].map((key) => ({ key, replacement: "[key]" })),
        ];
        for (const { key, replacement } of replacements) {
            if (key.length >= MIN_KEY_LENGTH) {
                await redactHistory(key, replacement)
                    // The error itself would quote the key.
                    .catch(() => console.error("Could not remove a key from the history."));
            }
        }
    }

    async function add({ link: text = "", token, header }: ManageInput, abortSignal?: AbortSignal) {
        const link = parseLink(text);
        await redactKeys(text, token);

        const known = await findByLink(link);
        const secrets = known?.secrets ?? { link: link.href };
        if (!token) {
            return connect(secrets, known?.server, abortSignal);
        }
        const headers = header ? { [header]: token } : { Authorization: `Bearer ${token.replace(/^Bearer\s+/i, "")}` };
        // The token takes the place of a sign-in.
        return connect({ ...secrets, headers, signIn: undefined, savedKeyHeader: undefined }, known?.server, abortSignal);
    }

    /** Connects a server with a key that the owner entered on the form. It stays out of the server's own row. */
    const connectWithKey = ({ link: text, header, key }: { link: string; header: string; key: string }, abortSignal?: AbortSignal) =>
        connectInTurn(async () => {
            const link = parseLink(text);
            const scope = mcpScope(link, header);
            if (!savedSecrets) {
                throw new McpError("Keys can't be saved here, because SECRETS_KEY is not set.");
            }
            const known = await findByLink(link);
            const previous = await savedSecrets.open(scope);
            // First, because a server that is saved without its key could not be used.
            await savedSecrets.save(scope, "MCP key", [key]);
            try {
                return await connect(
                    { ...known?.secrets ?? { link: link.href }, headers: toHeaders(header, key), signIn: undefined, savedKeyHeader: header },
                    known?.server, abortSignal);
            } catch (error) {
                await (previous ? savedSecrets.save(scope, "MCP key", previous) : savedSecrets.remove(scope));
                throw error;
            }
        }).catch((error) => ({ error: explainError(error) }));

    function requireSandboxes(needsHome = false): Sandboxes {
        if (!sandboxes) {
            throw new McpError("Servers can't run in a sandbox here, because E2B_API_KEY is not set. Tell the owner.");
        }
        if (needsHome && !sandboxes.hasHome) {
            throw new McpError("The home connection isn't set up for this bot (HOME_EGRESS_* settings). Tell the owner.");
        }
        return sandboxes;
    }

    function readHosts(hosts: string[] = []): string[] {
        try {
            return normalizeHosts(hosts);
        } catch (error) {
            throw new McpError(error instanceof Error ? error.message : String(error));
        }
    }

    /** How to run a server, from a 'run' call. Throws when it can't work. */
    function readSpec({ repo, install, start, env, hosts, proxyEnv }: ManageInput): SandboxSpec {
        if (!start?.trim()) {
            throw new McpError("'run' needs the command that starts the server over stdio, from its README.");
        }
        const homeHosts = readHosts(hosts);
        requireSandboxes(homeHosts.length > 0);
        return {
            repo: repo?.trim() ? parseLink(repo).href : undefined,
            install: install?.trim() || undefined,
            start: start.trim(),
            env: env && Object.keys(env).length > 0 ? env : undefined,
            home: homeHosts.length > 0 ? { hosts: homeHosts, envNames: proxyEnv ?? [] } : undefined,
        };
    }

    /** Names a sandboxed server after what the model suggests or its repository. */
    function chooseSandboxName(wanted: string | undefined, repo: string | undefined, taken: string[]): string {
        const name = (wanted ?? repo?.split("/").filter(Boolean).at(-1)?.replace(/\.git$/, "") ?? "server")
            .toLowerCase().replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "server";
        let unique = name;
        for (let number = 2; taken.includes(unique); number += 1) {
            unique = `${name}-${number}`;
        }
        return unique;
    }

    /** What the model should know about a server's home connection, so it can tell when traffic may not use it. */
    const describeHome = (spec: SandboxSpec, { proxyVariables }: Launched) => spec.home
        ? { homeConnection: spec.home.hosts, proxyVariables }
        : { homeConnection: "off" as const };

    /** Where a sandboxed server answers after a launch. */
    const toLaunched = (secrets: Secrets, spec: SandboxSpec, { sandboxId, url, token }: Launched): Secrets => ({
        ...secrets,
        sandbox: { id: sandboxId, spec },
        endpoint: { url, transport: "http" },
        headers: { Authorization: `Bearer ${token}` },
        signIn: undefined,
        savedKeyHeader: undefined,
    });

    /** The server's output can repeat its settings, so they are hidden in errors. */
    async function launch(spec: SandboxSpec, options: Parameters<Sandboxes["launch"]>[1]): Promise<Launched> {
        try {
            return await requireSandboxes(spec.home !== undefined).launch(spec, options);
        } catch (error) {
            if (!(error instanceof McpError)) {
                throw error;
            }
            const redactor = createRedactor();
            redactor.add(...listCredentials({ link: "sandbox:", sandbox: { id: "", spec } }));
            throw new McpError(redactor.hide(error.message));
        }
    }

    /** Starts a sandboxed server again with this spec, in its sandbox if that still exists, and reads its tools. */
    async function restart(server: Server, secrets: Secrets, spec: SandboxSpec, abortSignal?: AbortSignal) {
        const started = await launch(spec, { name: server.name, previous: secrets.sandbox?.id, abortSignal });
        const updated = await changeSecrets(server.id, (current) => toLaunched(current, spec, started));
        const { tools } = await access(updated, server.id, (granted) => findServer(new URL(started.url), granted, { fetch, abortSignal }));
        await database.update(mcpServers).set({ tools }).where(eq(mcpServers.id, server.id));
        return { connected: true, server: server.name, runsIn: "sandbox", ...describeHome(spec, started), ...describeTools(tools) };
    }

    async function run(input: ManageInput, abortSignal?: AbortSignal) {
        const spec = readSpec(input);
        const servers = await list();
        if (input.server && servers.some(({ name }) => name === input.server?.trim().toLowerCase())) {
            throw new McpError(`A server called "${cleanName(input.server)}" exists already. Use 'refresh' to restart it, or 'remove' it first.`);
        }
        for (const value of Object.values(spec.env ?? {})) {
            if (value.length >= MIN_KEY_LENGTH) {
                await redactHistory(value, "[key]").catch(() => console.error("Could not remove a key from the history."));
            }
        }
        const name = chooseSandboxName(input.server, spec.repo, servers.map((server) => server.name));
        const started = await launch(spec, { name, abortSignal });
        const secrets = toLaunched({ link: spec.repo ?? `sandbox:${name}` }, spec, started);
        try {
            const { tools } = await access(secrets, undefined, (granted) => findServer(new URL(started.url), granted, { fetch, abortSignal }));
            const [saved] = await database.insert(mcpServers).values({
                name,
                host: spec.repo ? describeLink(new URL(spec.repo)) : "sandbox",
                tools,
                ...await toColumns(secrets),
            }).returning();
            return { connected: true, server: saved!.name, runsIn: "sandbox", ...describeHome(spec, started), ...describeTools(tools) };
        } catch (error) {
            await sandboxes?.stop(started.sandboxId);
            throw error;
        }
    }

    const notSandboxed = ({ name }: Server) =>
        new McpError(`${name} is hosted elsewhere, so its traffic never passes the bot. Only servers started with 'run' can use the home connection.`);

    /** Turns the home connection of a sandboxed server on for some domains, or off, and restarts it. */
    async function setHome({ server: name, hosts, proxyEnv }: ManageInput, abortSignal?: AbortSignal) {
        const server = await find(name);
        const secrets = await openSecrets(server);
        if (!secrets.sandbox) {
            throw notSandboxed(server);
        }
        const homeHosts = readHosts(hosts);
        requireSandboxes(homeHosts.length > 0);
        const { spec } = secrets.sandbox;
        const home = homeHosts.length > 0 ? { hosts: homeHosts, envNames: proxyEnv ?? spec.home?.envNames ?? [] } : undefined;
        const { connected, homeConnection, proxyVariables } = await restart(server, secrets, { ...spec, home }, abortSignal);
        return { server: server.name, connected, homeConnection, proxyVariables };
    }

    /** Resumes a sandboxed server before a call, or sets it up again if its sandbox was deleted meanwhile. */
    async function wakeUp(server: Server, secrets: Secrets, abortSignal?: AbortSignal): Promise<Secrets> {
        if (!secrets.sandbox || await requireSandboxes().wake(secrets.sandbox.id)) {
            return secrets;
        }
        const { spec } = secrets.sandbox;
        const started = await launch(spec, { name: server.name, abortSignal });
        return changeSecrets(server.id, (current) => toLaunched(current, spec, started));
    }

    async function setTrusted(name: string | undefined, trusted: boolean) {
        const server = await find(name);
        await database.update(mcpServers).set({ trusted }).where(eq(mcpServers.id, server.id));
        return { server: server.name, trusted };
    }

    async function manage(input: ManageInput, abortSignal?: AbortSignal) {
        switch (input.action) {
            case "add":
                return connectInTurn(() => add(input, abortSignal));
            case "run":
                return connectInTurn(() => run(input, abortSignal));
            case "home":
                return connectInTurn(() => setHome(input, abortSignal));
            case "refresh":
                return connectInTurn(async () => {
                    const server = await find(input.server);
                    return connect(await openSecrets(server), server, abortSignal);
                });
            case "list":
                return Promise.all((await list()).map(async ({ name, host, tools, trusted, needsSignIn, secrets }) => {
                    const sandbox = (await vault.open(secrets))?.sandbox;
                    const runs = sandbox && { runsIn: "sandbox", homeConnection: sandbox.spec.home?.hosts ?? "off" };
                    return { server: name, host, tools: tools.length, trusted, needsSignIn, ...runs };
                }));
            case "read": {
                const server = await find(input.server);
                return describeTools(input.tools ? input.tools.map((name) => findTool(server, name)) : server.tools);
            }
            case "remove": {
                const server = await find(input.server);
                const secrets = await vault.open(server.secrets);
                await database.delete(mcpServers).where(eq(mcpServers.id, server.id));
                if (secrets?.sandbox) {
                    await sandboxes?.stop(secrets.sandbox.id);
                }
                if (secrets?.savedKeyHeader) {
                    await savedSecrets?.remove(mcpScope(new URL(secrets.link), secrets.savedKeyHeader));
                }
                return { removed: server.name };
            }
            case "trust":
            case "untrust":
                return setTrusted(input.server, input.action === "trust");
        }
    }

    const signInHelp = (name: string) =>
        `${name} needs the owner to sign in before you can use it. In a chat, use manageMcpServers with 'refresh' to send them a link. `
        + `In a scheduled run, only tell them. Don't call ${name} again until they have signed in.`;

    async function use({ server: serverName, tool: toolName, arguments: input = {} }: UseInput, abortSignal?: AbortSignal, maxLength?: number) {
        const server = await find(serverName);
        if (server.needsSignIn) {
            throw new McpError(signInHelp(server.name));
        }
        const definition = findTool(server, toolName);
        const secrets = await wakeUp(server, await openSecrets(server), abortSignal);
        if (!secrets.endpoint) {
            throw new McpError(signInHelp(server.name));
        }

        const { endpoint } = secrets;
        try {
            return await access(secrets, server.id, async (granted) => {
                const { text, failed } = await callTool(endpoint, definition, input, granted, { fetch, abortSignal, maxLength });
                return failed
                    // Wrong arguments are the usual reason, so show what the tool expects.
                    ? { error: granted.hide(text), inputSchema: definition.inputSchema }
                    : { result: granted.hide(text) };
            });
        } catch (error) {
            if (error instanceof SignInRequired) {
                // Some servers only want a sign-in once a tool is used. Remember it for 'refresh'.
                await changeSecrets(server.id, (current) =>
                    current.signIn?.tokens ? current : { ...current, signIn: { ...current.signIn, ...error.request } });
                throw new McpError(signInHelp(server.name));
            }
            throw error;
        }
    }

    /** Calls a tool for a watch, where no model looks at the call or its result. */
    const read: ReadMcpTool = async (call, { abortSignal, requireReadOnly }) => {
        try {
            const server = await find(call.server);
            if (requireReadOnly && findTool(server, call.tool).annotations?.readOnlyHint !== true) {
                throw new McpError(`${server.name} doesn't mark "${cleanName(call.tool)}" as read-only, so it can't be called again and again.`);
            }
            const answer = await use(call, abortSignal, MAX_READ_LENGTH);
            if (answer.result === undefined) {
                throw new McpError(answer.error);
            }
            return answer.result;
        } catch (error) {
            throw new Error(explainError(error).slice(0, SHORT_DESCRIPTION_LENGTH * 2));
        }
    };

    const manageMcpServers = tool({
        description:
            "Connect and manage MCP servers, which give you more tools. When the owner sends a link that could be an MCP server, even without a word about it, add it right away instead of asking first. "
            + "Then carry on with their request using useMcpTool, or say in a sentence or two what you can do now. Never repeat keys or tokens. "
            + "A server that only installs and runs on a computer (a repository or an npm or PyPI package that talks over stdio) can run in a cloud sandbox with 'run': read its README first and take the install and start commands from it. "
            + "The sandbox is Debian with root, git, Node and Python; the repository is cloned into the working directory. A server that uses a browser needs 'npx -y playwright install --with-deps chromium' in its install command. "
            + "If a sandboxed server's results show that a site blocks it (a Cloudflare challenge, HTTP 403), offer to turn on 'home' with the domains it needs.",
        inputSchema: manageInput,
        execute: (input, { abortSignal }) => manage(input, abortSignal).catch((error) => ({ error: explainError(error) })),
    });

    const useMcpTool = tool({
        description:
            "Use a tool of a connected MCP server. Your instructions list the servers and their tools. "
            + "Unless you have just seen the tool's input schema, get it first with manageMcpServers and 'read'.",
        inputSchema: useInput,
        execute: (input, { abortSignal }) => use(input, abortSignal).catch((error) => ({ error: explainError(error) })),
    });

    /** Turns a call that can't work into a refusal, so that the owner isn't asked about it. */
    const refuseInvalid = async <T>(decide: () => Promise<T>) => {
        try {
            return await decide();
        } catch (error) {
            return { type: "denied" as const, reason: `The owner was not asked. ${explainError(error)}` };
        }
    };

    const approval = {
        manageMcpServers: (input: ManageInput) => refuseInvalid(async () => {
            switch (input.action) {
                case "add":
                    parseLink(input.link ?? "");
                    return undefined;
                case "run":
                    // It runs someone else's code at the owner's expense.
                    readSpec(input);
                    return "user-approval" as const;
                case "home":
                    if (!(await openSecrets(await find(input.server))).sandbox) {
                        throw notSandboxed(await find(input.server));
                    }
                    // Turning it off is always fine. Turning it on lends the owner's IP address.
                    return readHosts(input.hosts).length > 0 ? "user-approval" as const : undefined;
                case "refresh":
                case "trust":
                    await find(input.server);
                    return undefined;
                default:
                    return undefined;
            }
        }),
        useMcpTool: (input: UseInput) => refuseInvalid(async () => {
            const server = await find(input.server);
            if (server.needsSignIn) {
                throw new McpError(signInHelp(server.name));
            }
            findTool(server, input.tool);
            return undefined;
        }),
    };

    /** Describes a call for the approval message. Returns undefined for other tools. */
    async function describeCall({ toolName, input }: ToolCallRequest): Promise<string | undefined> {
        if (toolName === "useMcpTool") {
            const call = useInput.parse(input);
            const server = await find(call.server);
            return [
                `Use ${server.name} (${server.host}): ${cleanName(findTool(server, call.tool).name)}`,
                JSON.stringify(call.arguments, null, 2),
                `${approvalReason} If I shouldn't ask about this server, say "always allow ${server.name}".`,
            ].join("\n\n");
        }
        if (toolName !== "manageMcpServers") {
            return undefined;
        }

        const parsed = manageInput.parse(input);
        const { action, link, token, server: name } = parsed;
        if (action === "add") {
            return `Connect the MCP server ${describeLink(parseLink(link ?? ""))}${token ? " with an API token" : ""}\n\n${approvalReason}`;
        }
        if (action === "run") {
            const spec = readSpec(parsed);
            return [
                `Run the MCP server ${spec.repo ? describeLink(new URL(spec.repo)) : `"${cleanName(name ?? "server")}"`} in a cloud sandbox`,
                [spec.install && `Install: ${spec.install}`, `Start: ${spec.start}`, spec.env && `Settings: ${Object.keys(spec.env).join(", ")}`]
                    .filter(Boolean).join("\n"),
                spec.home && `It may use your home internet connection for ${spec.home.hosts.join(", ")}.`,
                "This runs someone else's code in E2B. The sandbox costs about $0.13 an hour while it runs and pauses when unused.",
            ].filter(Boolean).join("\n\n");
        }
        if (action === "home") {
            const server = await find(name);
            return `Let ${server.name} use your home internet connection for ${readHosts(parsed.hosts).join(", ")}\n\n`
                + "Those sites will see your IP address. It can't reach anything else through it.";
        }
        const server = await find(name);
        return action === "trust"
            ? `Always allow ${server.name} (${server.host})\n\nAll of its tools will run without asking you, even after I have read text from someone else.`
            : `Connect ${server.name} (${server.host}) again and accept any changes to its tools\n\n${approvalReason}`;
    }

    /** The section of the instructions that lists the servers, or an empty text without any. */
    async function describeServers(): Promise<string> {
        const servers = await list();
        if (servers.length === 0) {
            return "";
        }
        const lines = servers.map(({ name, tools, needsSignIn }) => {
            const names = tools.slice(0, MAX_LISTED_TOOLS).map((entry) => cleanName(entry.name)).join(", ");
            const more = tools.length > MAX_LISTED_TOOLS ? ` and ${tools.length - MAX_LISTED_TOOLS} more` : "";
            const status = needsSignIn ? "waits for me to sign in" : "not connected yet";
            return `- ${name}: ${needsSignIn || tools.length === 0 ? status : `${names}${more}`}`;
        });
        return ["Connected MCP servers and their tools, for useMcpTool:", ...lines].join("\n");
    }

    /** Takes the sign-in that an answer belongs to. Every link works once, so a second answer finds nothing. */
    async function claimSignIn(state: string | null): Promise<{ server: Server; signIn: SignIn } | undefined> {
        for (const server of await list()) {
            const signIn = server.needsSignIn ? (await vault.open(server.secrets))?.signIn : undefined;
            if (!state || signIn?.pending?.state !== state) {
                continue;
            }
            let claimed: SignIn | undefined;
            await changeSecrets(server.id, (current) => {
                if (current.signIn?.pending?.state !== state) {
                    return current;
                }
                claimed = current.signIn;
                return { ...current, signIn: { ...current.signIn, pending: undefined } };
            });
            return claimed?.pending && claimed.pending.expiresAt > now().getTime() ? { server, signIn: claimed } : undefined;
        }
    }

    /**
     * Completes a sign-in with what the owner's browser brought back, whichever way it got here.
     * The message is for the owner and the history.
     */
    async function finishSignIn(answer: URLSearchParams): Promise<
        { status: "unknown" } | { status: "connected" | "failed"; message: string }
    > {
        const claimed = await claimSignIn(answer.get("state"));
        if (!claimed) {
            return { status: "unknown" };
        }
        const { server, signIn } = claimed;
        try {
            const completed = await completeSignIn(signIn, answer, fetch);
            const secrets = await changeSecrets(server.id, (current) => ({ ...current, signIn: completed }));
            const { endpoint, tools } = await access(secrets, server.id, (granted) => findServer(new URL(secrets.link), granted, { fetch }));
            await changeSecrets(server.id, (current) => ({ ...current, endpoint }));
            await database.update(mcpServers).set({ tools }).where(eq(mcpServers.id, server.id));
            return {
                status: "connected",
                message: `Signed in to ${server.name} (${server.host}). It is connected, with ${tools.length} ${tools.length === 1 ? "tool" : "tools"}.`,
            };
        } catch (error) {
            return {
                status: "failed",
                message: `Signing in to ${server.name} (${server.host}) didn't work. ${explainError(error)} Ask me to try ${server.name} again.`,
            };
        }
    }

    return { tools: { manageMcpServers, useMcpTool }, approval, describeCall, describeServers, finishSignIn, read, connectWithKey };
}
