import { createHash } from "node:crypto";
import { createOpenAI } from "@ai-sdk/openai";
import { APICallError, wrapLanguageModel, type LanguageModelMiddleware } from "ai";
import { z } from "zod";
import { PermanentError } from "../errors";
import { API_URL, SIGN_IN_HINT, type ChatGptSession } from "./session";

export const USAGE_URL = "https://chatgpt.com/settings/usage";

/** With a ChatGPT plan, OpenAI only accepts function tools that are grouped in a namespace. */
const NAMESPACE = { name: "bot", description: "The assistant's own tools." };

const apiError = z.object({ code: z.string().nullish(), param: z.string().nullish() });

/** A failed request, or an event that reports the failure once the reply has started. */
const failure = z.object({
    message: z.string(),
    statusCode: z.number(),
    responseHeaders: z.record(z.string(), z.string()).optional(),
    responseBody: z.string().optional(),
    data: z.union([
        z.object({ response: z.object({ error: apiError }) }).transform(({ response }) => response.error),
        z.object({ error: apiError }).transform(({ error }) => error),
        apiError,
    ]).optional().catch(undefined),
});

/** The only failures with a code that OpenAI's "Errors and recovery" page says to try again. */
const TEMPORARY_CODES = new Set([
    "server_error",
    "subscription_sharing_usage_unavailable",
    "subscription_sharing_user_unavailable",
]);

/** OpenAI can turn a request away before the model sees it, with `{ detail }` instead of its usual error. */
function readDetail(body = ""): string | undefined {
    try {
        return z.object({ detail: z.string() }).parse(JSON.parse(body)).detail;
    } catch {
        return undefined;
    }
}

/** Explains OpenAI's errors to the owner. Only an `APICallError` is retried by the SDK, and at most twice. */
async function explainError(error: unknown, session: ChatGptSession): Promise<unknown> {
    const { data: failed } = failure.safeParse(error);
    if (!failed) {
        return error;
    }

    const { statusCode, data, responseHeaders, responseBody } = failed;
    const code = data?.code ?? `status ${statusCode}`;
    const message = readDetail(responseBody) ?? failed.message;
    console.error("ChatGPT request failed:", {
        statusCode,
        code,
        message,
        param: data?.param,
        requestId: responseHeaders?.["x-request-id"],
    });

    if (code === "subscription_sharing_usage_limit_exceeded" || statusCode === 429) {
        return new PermanentError(
            `You have reached a usage limit of your ChatGPT plan, or the one you set for this app. Check it at ${USAGE_URL}, `
            + "or choose another model with /model.",
        );
    }
    if (code === "subscription_sharing_user_not_eligible") {
        return new PermanentError("Your ChatGPT account or workspace can't use its plan in other apps.");
    }
    if (statusCode === 401) {
        // Renewing the token either fixes this or shows that the sign-in was revoked.
        await session.expireAccessToken().catch((error) => console.error("Could not expire the access token:", error));
        return new Error(`OpenAI did not accept the ChatGPT sign-in (${code}). Please try again. If this keeps happening: ${SIGN_IN_HINT}`);
    }

    const explanation = `ChatGPT could not answer: ${message} (${code}${data?.param ? `, ${data.param}` : ""})`;
    if (statusCode >= 500 && (!data?.code || TEMPORARY_CODES.has(data.code))) {
        return APICallError.isInstance(error) ? error : new Error(explanation);
    }
    return new PermanentError(explanation);
}

/**
 * Sent as `prompt_cache_key` and as the `session-id` header. ChatGPT routes a request to the server that holds
 * its cache by the header, as Codex's client notes; without it, nearly every call missed the cache.
 */
const PROMPT_CACHE_KEY = "michal-owner";

/** Applies OpenAI's rules for requests that use a ChatGPT plan. The provider already sends `stream: true`. */
const createPlanRules = (session: ChatGptSession): LanguageModelMiddleware => ({
    specificationVersion: "v4",
    transformParams: async ({ params }) => ({
        ...params,
        tools: params.tools?.map((tool) => tool.type === "function"
            ? {
                ...tool,
                // Otherwise OpenAI makes optional parameters required.
                strict: tool.strict ?? false,
                providerOptions: { ...tool.providerOptions, openai: { namespace: NAMESPACE } },
            }
            : tool),
        prompt: params.prompt.map((message) => message.role === "assistant"
            ? {
                ...message,
                // Calls from a run that was paused on another model have no namespace yet.
                content: message.content.map((part) => part.type === "tool-call"
                    ? {
                        ...part,
                        providerOptions: {
                            ...part.providerOptions,
                            openai: { ...part.providerOptions?.openai, namespace: NAMESPACE.name },
                        },
                    }
                    : part),
            }
            : message),
        providerOptions: {
            ...params.providerOptions,
            openai: { ...params.providerOptions?.openai, store: false, systemMessageMode: "developer", promptCacheKey: PROMPT_CACHE_KEY },
        },
    }),
    async wrapStream({ doStream }) {
        try {
            const { stream, ...result } = await doStream();
            return {
                ...result,
                stream: stream.pipeThrough(new TransformStream({
                    async transform(part, controller) {
                        controller.enqueue(part.type === "error"
                            ? { ...part, error: await explainError(part.error, session) }
                            : part);
                    },
                })),
            };
        } catch (error) {
            throw await explainError(error, session);
        }
    },
});

/**
 * Lets another provider continue a run that was paused on ChatGPT. Its reasoning is encrypted for
 * OpenAI, and Mistral only accepts tool call IDs of exactly nine letters and digits.
 */
export const withoutChatGptParts: LanguageModelMiddleware = {
    specificationVersion: "v4",
    async transformParams({ params }) {
        const callIds = new Set(params.prompt.flatMap((message) => message.role === "assistant"
            ? message.content.flatMap((part) => part.type === "tool-call" && part.providerOptions?.openai ? part.toolCallId : [])
            : []));
        const withShortId = <Part extends { toolCallId: string }>(part: Part) => callIds.has(part.toolCallId)
            ? { ...part, toolCallId: createHash("sha256").update(part.toolCallId).digest("hex").slice(0, 9) }
            : part;

        return {
            ...params,
            prompt: params.prompt.map((message) => {
                switch (message.role) {
                    case "assistant":
                        return {
                            ...message,
                            content: message.content
                                .filter((part) => part.type !== "reasoning" || !part.providerOptions?.openai)
                                .map((part) => part.type === "tool-call" ? withShortId(part) : part),
                        };
                    case "tool":
                        return {
                            ...message,
                            content: message.content.map((part) => part.type === "tool-result" ? withShortId(part) : part),
                        };
                    default:
                        return message;
                }
            }),
        };
    },
};

const modelList = z.object({
    models: z.array(z.object({
        slug: z.string(),
        visibility: z.string().optional(),
        context_window: z.number().int().positive().nullish(),
    })),
});

/** The models of the owner's ChatGPT plan. Only for the owner: guests must never cause a request here. */
export function createChatGpt(session: ChatGptSession, baseURL = API_URL) {
    const openai = createOpenAI({ baseURL, apiKey: session.getAccessToken, headers: { "session-id": PROMPT_CACHE_KEY } });
    const planRules = createPlanRules(session);

    const windows = new Map<string, number | undefined>();

    /** Lists the IDs that the plan offers. Throws if the owner isn't signed in. */
    async function listModels(): Promise<string[]> {
        const accessToken = await session.getAccessToken();
        const response = await fetch(`${baseURL}/models`, {
            headers: { Authorization: `Bearer ${accessToken}` },
            signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) {
            throw new Error(`Could not list the ChatGPT models (status ${response.status}).`);
        }
        const { models } = modelList.parse(await response.json());
        for (const model of models) {
            windows.set(model.slug, model.context_window ?? undefined);
        }
        return models.filter(({ visibility }) => visibility === "list").map(({ slug }) => slug);
    }

    return {
        model: (modelId: string) => wrapLanguageModel({ model: openai.responses(modelId), middleware: planRules }),
        listModels,
        async contextWindow(modelId: string) {
            if (!windows.has(modelId)) {
                await listModels();
                if (!windows.has(modelId)) {
                    windows.set(modelId, undefined);
                }
            }
            return windows.get(modelId);
        },
    };
}
