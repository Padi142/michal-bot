import { expect, test } from "bun:test";
import { FRIEND_PERSONALITY, guestInstructions } from "./guest_persona";

const friend = { id: 4, name: "Kris", chatId: 1, handle: "kris", approved: true, pronouns: "she/her", added: "2026-12-01" };

test("only approved friends get the personality, and the instructions mention nobody but the user", () => {
    const forFriend = guestInstructions({ friend, username: "kris", now: "Sat, 26 Dec 2026 at 20:00" });
    expect(forFriend).toContain(FRIEND_PERSONALITY);
    expect(forFriend).toContain(`"name":"Kris"`);
    expect(forFriend).toContain("never guess, hint or make anything up about them");
    expect(forFriend).toContain("Write in Czech");

    for (const stranger of [undefined, { ...friend, approved: false }]) {
        const text = guestInstructions({ friend: stranger, username: "someone", now: "now" });
        expect(text).not.toContain("rat");
        expect(text).toContain("friend request");
    }
});
