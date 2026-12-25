import { z } from "zod";
import page from "./form.txt" with { type: "text" };
import type { FormReply, SecretRequests } from "./requests";

export const FORM_PATH = "/secret";
/** Enough for the longest values. */
const MAX_BODY_BYTES = 64 * 1_024;

const body = z.object({
    id: z.string().max(100),
    initData: z.string().max(8_192),
    nonce: z.string().max(100),
    values: z.array(z.string()).max(10).optional(),
    useSaved: z.boolean().optional(),
    save: z.boolean().optional(),
});

const hashOf = (tag: "script" | "style") => {
    const content = page.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))![1]!;
    return `'sha256-${new Bun.CryptoHasher("sha256").update(content).digest("base64")}'`;
};

const headers = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Strict-Transport-Security": "max-age=31536000",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    // Nothing but this page's own script runs, and it can only talk to this server. Telegram's web version shows it in a frame.
    "Content-Security-Policy": `default-src 'none'; script-src ${hashOf("script")}; style-src ${hashOf("style")}; connect-src 'self'; `
        + "form-action 'none'; base-uri 'none'; frame-ancestors https://web.telegram.org",
};

const statusCodes: Record<FormReply["status"], number> = { form: 200, sent: 200, cancelled: 200, invalid: 422, gone: 410 };

/**
 * The page on which the owner enters something, and what it talks to. It is open to the internet: the page
 * itself says nothing, and everything else needs Telegram's proof that the owner opened it. Never logs a
 * request, and answers the same whatever was wrong with it.
 */
export function createFormRoutes(requests: Pick<SecretRequests, "open" | "submit" | "cancel">, publicUrl: URL) {
    const respond = (reply: FormReply) => Response.json(reply, { status: statusCodes[reply.status], headers });

    const post = (handle: (input: z.infer<typeof body>) => Promise<FormReply>) => ({
        POST: async (request: Request): Promise<Response> => {
            const isOurs = request.headers.get("origin") === publicUrl.origin
                && request.headers.get("content-type")?.split(";")[0] === "application/json"
                && Number(request.headers.get("content-length") ?? Infinity) <= MAX_BODY_BYTES;
            if (!isOurs) {
                return respond({ status: "gone" });
            }
            try {
                const input = body.safeParse(await request.json());
                return respond(input.success ? await handle(input.data) : { status: "gone" });
            } catch {
                // An error could quote what was sent.
                return respond({ status: "gone" });
            }
        },
    });

    return {
        [FORM_PATH]: { GET: () => new Response(page, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } }) },
        [`${FORM_PATH}/open`]: post(({ id, initData }) => requests.open(id, initData)),
        [`${FORM_PATH}/submit`]: post(({ id, initData, ...answer }) => requests.submit(id, initData, answer)),
        [`${FORM_PATH}/cancel`]: post(({ id, initData, nonce }) => requests.cancel(id, initData, nonce)),
    };
}
