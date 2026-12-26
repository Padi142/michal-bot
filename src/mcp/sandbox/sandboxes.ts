import Sandbox, { CommandExitError, NotFoundError } from "@e2b/code-interpreter";
import { signGrant } from "../../egress/grants";
import { McpError } from "../connection";
import bridgeSource from "./bridge.mjs" with { type: "text" };

/** How to run an MCP server that has no hosted version, as its README describes it. */
export interface SandboxSpec {
    /** A git repository to clone into the working directory first. */
    repo?: string;
    /** Runs once in the working directory, as root. */
    install?: string;
    /** Starts the server, which talks MCP on stdin and stdout. */
    start: string;
    /** For the server's own settings, such as an API key. */
    env?: Record<string, string>;
    /** Sends the server's web traffic out through the owner's home connection, for these domains. */
    home?: {
        hosts: string[];
        /** The server's own proxy variables, such as ALZA_PROXY_URL, besides HTTPS_PROXY and the like. */
        envNames: string[];
    };
}

export interface Launched {
    sandboxId: string;
    /** With the home connection: every variable that points the server at it, including ones found in its code. */
    proxyVariables?: string[];
    /** The server's Streamable HTTP endpoint. */
    url: string;
    /** For `Authorization: Bearer`. Without it, the bridge answers nothing. */
    token: string;
}

/** Cloud sandboxes for MCP servers. Tests replace them with local processes. */
export interface Sandboxes {
    /** Whether `home` can work, because the home proxy is set up. */
    readonly hasHome: boolean;
    /**
     * Starts a server: in its previous sandbox if that still exists, which skips the install,
     * or in a new one. Throws McpError with the server's output when it doesn't start.
     */
    launch(spec: SandboxSpec, options: { name: string; previous?: string; abortSignal?: AbortSignal }): Promise<Launched>;
    /** Resumes a paused sandbox and keeps it running for a while. False when it is gone. */
    wake(sandboxId: string): Promise<boolean>;
    stop(sandboxId: string): Promise<void>;
}

/** The tunnel to the home proxy (src/egress/home_proxy.ts). */
export interface HomeEgress {
    /** The tunnel's hostname, behind Cloudflare Access. */
    host: string;
    /** The Access service token that lets sandboxes through. */
    clientId: string;
    clientSecret: string;
    /** Signs the proxy credentials. The home proxy has the same one. */
    secret: string;
}

export function loadHomeEgress(env: Record<string, string | undefined> = Bun.env): HomeEgress | undefined {
    const host = env.HOME_EGRESS_HOST?.trim();
    const clientId = env.HOME_EGRESS_CLIENT_ID?.trim();
    const clientSecret = env.HOME_EGRESS_CLIENT_SECRET?.trim();
    const secret = env.HOME_EGRESS_SECRET?.trim();
    return host && clientId && clientSecret && secret ? { host, clientId, clientSecret, secret } : undefined;
}

/** A sandbox pauses after this long without a call, and costs nothing while paused. */
const IDLE_MS = 10 * 60_000;
/** A paused sandbox is deleted after this, and set up again from scratch when the server is used. */
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const READY_TIMEOUT_MS = 3 * 60_000;
const PORT = 8000;
const PROXY_PORT = 1080;
const WORKDIR = "/opt/server";
const BRIDGE = "/opt/mcp/bridge.mjs";
const MAX_OUTPUT_LENGTH = 1_500;

/** E2B's errors say what went wrong without secrets, but McpError is what the model gets to see. */
async function explained<T>(work: () => Promise<T>, abortSignal?: AbortSignal): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof McpError || abortSignal?.aborted) {
            throw error;
        }
        const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        throw new McpError(`The sandbox didn't work out. ${message.slice(0, 400)}`);
    }
}

const STANDARD_PROXY_VARIABLES = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"];
const MAX_FOUND_VARIABLES = 10;

/**
 * Picks a server's own proxy settings out of names found in its files, such as ALZA_PROXY_URL. They matter
 * because browsers that Playwright starts ignore HTTPS_PROXY, so a server passes its proxy on only from these.
 * NO_PROXY lists are exceptions, not proxies, so they are left out.
 */
export function pickProxyVariables(found: string): string[] {
    const names = found.split(/\s+/).filter((name) =>
        /^(?:[A-Z][A-Z\d_]{0,60}_)?PROXY(?:_(?:URL|URI|SERVER|ADDRESS))?$/.test(name) && !/(^|_)NO_PROXY/.test(name) && !STANDARD_PROXY_VARIABLES.includes(name));
    return [...new Set(names)].sort().slice(0, MAX_FOUND_VARIABLES);
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
const lastLines = (text: string) => text.trim().slice(-MAX_OUTPUT_LENGTH);

/** Runs MCP servers in E2B sandboxes, 2 vCPUs and 2 GiB each, which is enough for a headless browser. */
export function createE2bSandboxes({ apiKey, home }: { apiKey: string; home?: HomeEgress }): Sandboxes {
    async function open(sandboxId: string): Promise<Sandbox | undefined> {
        try {
            return await Sandbox.connect(sandboxId, { apiKey, timeoutMs: IDLE_MS });
        } catch (error) {
            if (error instanceof NotFoundError) {
                return undefined;
            }
            throw error;
        }
    }

    async function run(sandbox: Sandbox, command: string, envs: Record<string, string> = {}, timeoutMs = 60_000) {
        try {
            return await sandbox.commands.run(command, { user: "root", envs, timeoutMs });
        } catch (error) {
            if (error instanceof CommandExitError) {
                throw new McpError(`This failed with exit code ${error.exitCode}: ${command.slice(0, 300)}\n${lastLines(`${error.stdout}\n${error.stderr}`)}`);
            }
            throw error;
        }
    }

    async function create(spec: SandboxSpec, name: string): Promise<Sandbox> {
        const sandbox = await Sandbox.create({
            apiKey,
            timeoutMs: IDLE_MS,
            lifecycle: { onTimeout: "pause", autoResume: false, pausedRetentionMs: RETENTION_MS },
            metadata: { purpose: "mcp-server", server: name },
        });
        try {
            await run(sandbox, `mkdir -p /opt/mcp ${spec.repo ? "" : WORKDIR}`);
            if (spec.repo) {
                await run(sandbox, `git clone --depth 1 ${quote(spec.repo)} ${WORKDIR}`, {}, 5 * 60_000);
            }
            if (spec.install) {
                await run(sandbox, `cd ${WORKDIR} && ${spec.install}`, spec.env, INSTALL_TIMEOUT_MS);
            }
            return sandbox;
        } catch (error) {
            await sandbox.kill().catch(() => {});
            throw error;
        }
    }

    /** The proxy variables that the server's own files mention, such as in its README. */
    async function findProxyVariables(sandbox: Sandbox): Promise<string[]> {
        const { stdout } = await run(sandbox, [
            `cd ${WORKDIR} && grep -rhoE '[A-Z][A-Z0-9_]*PROXY[A-Z0-9_]*'`,
            "--include='*.md' --include='*.example' --include='*.env*' --include='*.ts' --include='*.js' --include='*.mjs' --include='*.py' --include='*.json' --include='*.toml' --include='*.yaml' --include='*.yml'",
            "--exclude-dir=node_modules --exclude-dir=.git --exclude-dir='.venv*' --exclude-dir=dist . 2>/dev/null | sort -u | head -200; true",
        ].join(" "));
        return pickProxyVariables(stdout);
    }

    /** Starts the tunnel to the home proxy and returns the variables that send the server's traffic through it. */
    async function connectHome(sandbox: Sandbox, spec: SandboxSpec, name: string): Promise<{ env: Record<string, string>; variables?: string[] }> {
        if (!spec.home) {
            return { env: {} };
        }
        if (!home) {
            throw new McpError("The home connection isn't set up for this bot, so it can't be used.");
        }
        await run(sandbox, [
            "test -x /usr/local/bin/cloudflared || {",
            "case $(uname -m) in aarch64|arm64) arch=arm64;; *) arch=amd64;; esac;",
            "curl -fsSL -o /usr/local/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$arch",
            "&& chmod +x /usr/local/bin/cloudflared; }",
        ].join(" "), {}, 3 * 60_000);
        // The token only reaches cloudflared's environment, never a command line.
        const tunnel = await sandbox.commands.run(
            `cloudflared access tcp --hostname ${quote(home.host)} --url 127.0.0.1:${PROXY_PORT} > /tmp/home-tunnel.log 2>&1`,
            { user: "root", background: true, timeoutMs: 0, envs: { TUNNEL_SERVICE_TOKEN_ID: home.clientId, TUNNEL_SERVICE_TOKEN_SECRET: home.clientSecret } },
        );
        await tunnel.disconnect();
        const { username, password } = signGrant(home.secret, { server: name, hosts: spec.home.hosts });
        // HTTP CONNECT, because clients then always send names, which the grant can check. With SOCKS, some resolve them first.
        const proxy = `http://${username}:${password}@127.0.0.1:${PROXY_PORT}`;
        // The model may miss a server's own variable, and then a browser would go out directly, so look for them too.
        const variables = [...new Set([...STANDARD_PROXY_VARIABLES, ...spec.home.envNames, ...await findProxyVariables(sandbox)])];
        return {
            env: {
                ...Object.fromEntries(variables.map((key) => [key, proxy])),
                NO_PROXY: "localhost,127.0.0.1",
                no_proxy: "localhost,127.0.0.1",
                NODE_USE_ENV_PROXY: "1",
            },
            variables,
        };
    }

    /** Waits until the server has answered `initialize`, or explains why it didn't. */
    async function waitUntilReady(url: string, token: string, abortSignal?: AbortSignal) {
        const deadline = Date.now() + READY_TIMEOUT_MS;
        let last = "";
        while (Date.now() < deadline) {
            abortSignal?.throwIfAborted();
            try {
                const response = await fetch(new URL("/health", url), {
                    headers: { authorization: `Bearer ${token}` },
                    signal: AbortSignal.timeout(READY_TIMEOUT_MS),
                });
                if (response.ok) {
                    return;
                }
                if (response.status === 503) {
                    const { error, log } = await response.json() as { error?: string; log?: string };
                    throw new McpError(`The server didn't start. ${error ?? ""}\n${lastLines(log ?? "")}`);
                }
                last = `HTTP ${response.status}`;
            } catch (error) {
                if (error instanceof McpError) {
                    throw error;
                }
                last = error instanceof Error ? error.name : "error";
            }
            await Bun.sleep(1_000);
        }
        throw new McpError(`The server didn't start within ${READY_TIMEOUT_MS / 60_000} minutes (${last}).`);
    }

    return {
        hasHome: home !== undefined,

        launch: (spec, { name, previous, abortSignal }) => explained(async () => {
            const reused = previous ? await open(previous) : undefined;
            const sandbox = reused ?? await create(spec, name);
            try {
                abortSignal?.throwIfAborted();
                // The brackets keep pkill from matching its own shell.
                await run(sandbox, "pkill -f '[b]ridge.mjs'; pkill -f '[c]loudflared access'; true");
                const home = await connectHome(sandbox, spec, name);
                await sandbox.files.write(BRIDGE, bridgeSource, { user: "root" });
                const token = crypto.randomUUID() + crypto.randomUUID();
                const bridge = await sandbox.commands.run(`node ${BRIDGE} >> /tmp/mcp-bridge.log 2>&1`, {
                    user: "root",
                    background: true,
                    timeoutMs: 0,
                    envs: { ...spec.env, ...home.env, MCP_TOKEN: token, MCP_COMMAND: spec.start, MCP_CWD: WORKDIR, MCP_PORT: String(PORT) },
                });
                await bridge.disconnect();
                const url = `https://${sandbox.getHost(PORT)}/mcp`;
                await waitUntilReady(url, token, abortSignal);
                return { sandboxId: sandbox.sandboxId, url, token, proxyVariables: home.variables };
            } catch (error) {
                // A sandbox that was set up for nothing would only cost money.
                if (!reused) {
                    await sandbox.kill().catch(() => {});
                }
                throw error;
            }
        }, abortSignal),

        wake: (sandboxId) => explained(async () => (await open(sandboxId)) !== undefined),

        async stop(sandboxId) {
            await Sandbox.kill(sandboxId, { apiKey }).catch(() => {});
        },
    };
}
