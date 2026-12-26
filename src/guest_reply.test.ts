import { expect, spyOn, test } from "bun:test";
import { GUEST_FAILURE, replyToGuest } from "./guest_reply";

/** Runs the handler with a model that fails like it did on the Pi, and records who got what. */
async function failingReply(friend: { name: string; approved: boolean } | undefined) {
    const toGuest: string[] = [];
    const toOwner: string[] = [];
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
        await replyToGuest({ username: "kris", message: "Jasně, v sobotu můžu" }, {
            generate: async () => {
                throw Object.assign(new Error("Mistral API key is missing."), { name: "AI_LoadAPIKeyError" });
            },
            send: async (text) => toGuest.push(text),
            notifyOwner: async (text) => toOwner.push(text),
            findFriend: async () => friend,
        });
    } finally {
        error.mockRestore();
    }
    return { toGuest, toOwner };
}

test("a friend's message that can't be answered reaches the owner, and the friend never sees the error", async () => {
    const { toGuest, toOwner } = await failingReply({ name: "Kris", approved: true });
    expect(toGuest).toEqual([GUEST_FAILURE]);
    expect(toOwner).toHaveLength(1);
    expect(toOwner[0]).toContain("Kris (@kris) (AI_LoadAPIKeyError)");
    expect(toOwner[0]).toContain("Jasně, v sobotu můžu");
    // A stranger's message already went to the owner before the model ran.
    expect((await failingReply(undefined)).toOwner[0]).not.toContain("v sobotu");
});
