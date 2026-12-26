import { streamText } from "ai";

/**
 * What generateText would return, through streamText: a ChatGPT plan only answers in streams. Throws the provider's
 * own error, which streamText otherwise only hands to onError.
 */
export async function streamedText(options: Parameters<typeof streamText>[0]): Promise<string> {
    let failure: unknown;
    const result = streamText({ ...options, onError: ({ error }) => { failure = error; } });
    const text = await Promise.resolve(result.text).catch((error: unknown) => {
        throw failure ?? error;
    });
    if (failure !== undefined) {
        throw failure;
    }
    return text;
}
