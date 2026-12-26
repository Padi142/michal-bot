import { describe, expect, test } from "bun:test";
import { commandMenus, describeCommands } from "./commands";
import { describeContextUsage } from "./context";

describe("commands", () => {
    test("guests only see what answers them, the owner sees everything", () => {
        expect(describeCommands(false)).toBe([
            "/help\n  List the commands", "/start\n  Say hello", "/quiz\n  Join the cheese quiz (approved friends)",
            "/unquiz\n  Leave the cheese quiz", "/score\n  Cheese quiz leaderboard",
        ].join("\n"));
        expect(describeCommands(true)).toContain("/contextsize · /contextsize 150000\n  Show or set the history budget");
        const [everyone, owner] = commandMenus("-100123", "42");
        expect(everyone!.commands.map(({ command }) => command)).toEqual(["help", "start", "quiz", "unquiz", "score"]);
        // In a group, only the owner gets the owner's menu.
        expect(owner!.scope).toEqual({ type: "chat_member", chat_id: "-100123", user_id: 42 });
        expect(commandMenus("42")[1]!.scope).toEqual({ type: "chat", chat_id: "42" });
    });
});

test("/context labels its estimates and scope, and counts against the budget and the window", () => {
    const usage = {
        model: "small-model", window: 32_000, historyBudget: 300_000, messageRoom: 20_000,
        instructions: 2_000, tools: 6_000, toolCount: 40, conversation: 3_000, messages: 7, hasSummary: true,
    };
    const text = describeContextUsage(usage);
    expect(text).toContain("estimated");
    expect(text).toContain("Messages from before /clearcontext");
    expect(text).toContain("Conversation: 3,000 of 300,000 (1%), 297,000 left of the history budget");
    expect(text).toContain("7 messages and a summary of earlier ones");
    expect(text).toContain("With small-model, only about 20,000 fit.");
    expect(text).toContain("Whole request: 11,000 of 32,000 (34%), 21,000 left of small-model's window");
});
