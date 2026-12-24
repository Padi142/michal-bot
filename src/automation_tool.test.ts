import type { ModelMessage } from "ai";
import { describe, expect, test } from "bun:test";
import { createAutomationTool } from "./automation_tool";
import type { scheduledMessages } from "./db/schema";
import { OUTSIDE_NOTES } from "./outside_content";

const now = new Date("2027-01-10T12:00:00Z");

const daily: typeof scheduledMessages.$inferSelect = {
    id: 3,
    chatId: 42,
    message: "Summarise the cheese news",
    scheduledFor: "2027-01-11T07:00:00.000Z",
    sent: false,
    created: "2027-01-01",
    kind: "prompt",
    cron: "0 8 * * *",
    failures: 0,
};

const { approval, describe: describeCall } = createAutomationTool({
    list: async () => [],
    find: async (id) => id === daily.id ? daily : undefined,
    save: async () => daily,
    remove: async () => {},
}, () => now);

const clean: ModelMessage[] = [{ role: "user", content: "Every morning, summarise the news" }];
const steered: ModelMessage[] = [{ role: "user", content: `${OUTSIDE_NOTES.forwarded}\n\nEvery morning, summarise the news` }];

describe("manageCronJobs approval", () => {
    test.each([
        ["listing", { action: "list", type: "reminder" }, undefined],
        ["a one-off reminder", { action: "add", type: "reminder", message: "Call mum", scheduledTime: "in 2 hours" }, undefined],
        ["a repeating reminder", { action: "add", type: "reminder", message: "Call mum", scheduledTime: "0 8 * * *" }, "user-approval"],
        ["a one-off prompt", { action: "add", type: "prompt", message: "Check news", scheduledTime: "in 2 hours" }, "user-approval"],
        ["changing the time", { action: "update", type: "reminder", id: 3, scheduledTime: "0 9 * * *" }, "user-approval"],
        ["removing", { action: "remove", type: "reminder", id: 3 }, "user-approval"],
    ] as const)("%s, once the run has read someone else's text", async (_name, input, expected) => {
        expect(await approval(input, { messages: steered })).toBe(expected);
        expect(await approval(input, { messages: clean })).toBeUndefined();
    });

    test.each([
        ["a past time", { action: "add", type: "prompt", message: "Check news", scheduledTime: "2027-01-10T09:00:00" }],
        ["a date croner would accept", { action: "add", type: "prompt", message: "Check news", scheduledTime: "2027-02-01 09:00" }],
        ["an unknown ID", { action: "remove", type: "reminder", id: 9 }],
    ] as const)("refuses %s without asking", async (_name, input) => {
        expect(await approval(input, { messages: clean })).toMatchObject({ type: "denied" });
    });

    test("shows the whole prompt and the next runs, also when only the time changes", async () => {
        const description = await describeCall({ action: "update", id: 3, scheduledTime: "30 9 * * 1" });
        expect(description).toStartWith("Update automation 3:");
        for (const day of [11, 18, 25]) {
            expect(description).toContain(`${day} January 2027 at 09:30`);
        }
        expect(description).toEndWith("Prompt:\nSummarise the cheese news");
    });
});
