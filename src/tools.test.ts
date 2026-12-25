import { expect, spyOn, test } from "bun:test";

// The module connects to these on import. Nothing here makes a request.
Bun.env.BOT_TOKEN ||= "1:test";
Bun.env.TURSO_DATABASE_URL ||= "file::memory:";
const { needsForm, ownerToolApproval, ownerTools, privateInputProblem, scheduler, taskToolApproval, unattendedTools } = await import("./tools");

test("deleting personal records auto-approves without prompting", () => {
    expect(ownerToolApproval.db_crud({ operation: "delete", table: "todos", data: { id: 1 } })).toBeUndefined();
    expect(ownerToolApproval.db_crud({ operation: "delete", table: "fridgeItems", data: { id: 1 } })).toBeUndefined();
});

test("changing scheduledMessages through db_crud is redirected to manageCronJobs", () => {
    expect(ownerToolApproval.db_crud({ operation: "delete", table: "scheduledMessages", data: { id: 1 } }))
        .toMatchObject({ type: "denied" });
});

test("deciding who is a friend always asks", () => {
    expect(ownerToolApproval.db_crud({ operation: "update", table: "friends", data: { id: 1, approved: true } }))
        .toBe("user-approval");
    expect(ownerToolApproval.db_crud({ operation: "read", table: "friends" })).toBeUndefined();
});

test("memory, code execution, and owner messages have no approval gate", () => {
    expect("runCode" in ownerToolApproval).toBe(false);
    expect("sendMessage" in ownerToolApproval).toBe(false);
    expect("rememberFact" in ownerToolApproval).toBe(false);
    expect("updateFact" in ownerToolApproval).toBe(false);
    expect("forgetFact" in ownerToolApproval).toBe(false);
});

test("workspace tools are registered on ownerTools with validation approvals", () => {
    expect("listWorkspaces" in ownerTools).toBe(true);
    expect("getWorkspace" in ownerTools).toBe(true);
    expect("searchWorkspaces" in ownerTools).toBe(true);
    expect("manageWorkspace" in ownerTools).toBe(true);
    expect("manageWorkspaceItems" in ownerTools).toBe(true);
    expect("manageWorkspace" in ownerToolApproval).toBe(true);
    expect("manageWorkspaceItems" in ownerToolApproval).toBe(true);
});

test("private input is always asked for with a form, also in background tasks, and refused where it isn't safe", async () => {
    const names = ["browserFillPrivate", "callApiWithKey", "connectMcpWithKey"] as const;
    for (const name of names) {
        expect([name, name in ownerTools, name in unattendedTools, needsForm({ toolName: name })]).toEqual([name, true, true, true]);
        expect(taskToolApproval[name]).toBe(ownerToolApproval[name]);
    }
    expect(needsForm({ toolName: "sendMessageToFriend" })).toBe(false);
    // The tests have no PUBLIC_URL.
    expect(privateInputProblem).toBeDefined();
    expect(await ownerToolApproval.callApiWithKey(
        { url: "https://api.test/", method: "GET", contentType: "application/json", keyHeader: "Authorization", purpose: "x" }, { toolCallId: "1" },
    )).toMatchObject({ type: "denied", reason: expect.stringContaining("Don't ask for keys in the chat") });
});

test("only the owner's chat can start background tasks", () => {
    expect("startBackgroundTask" in ownerTools).toBe(true);
    expect(Object.keys(unattendedTools).filter((name) => name.includes("BackgroundTask"))).toEqual([]);
    expect("manageWatches" in ownerTools).toBe(true);
    expect("manageWatches" in unattendedTools).toBe(false);
});

test("a background task asks before using a website and doesn't share the chat's set of browser tools", () => {
    for (const name of ["browserNavigate", "browserClick", "browserFill", "browserSelect"] as const) {
        expect(taskToolApproval[name]).toBe(ownerToolApproval[name]);
        expect(unattendedTools[name]).not.toBe(ownerTools[name]);
    }
});

test("a background task keeps the approvals and can't schedule another run of the assistant", async () => {
    const add = { action: "add", message: "Again", scheduledTime: "in 1 hour" } as const;
    expect(await taskToolApproval.manageCronJobs({ ...add, type: "prompt" })).toMatchObject({ type: "denied" });
    expect(await taskToolApproval.manageCronJobs({ ...add, type: "reminder" })).toBeUndefined();

    // Stubbed, because this module uses the database from the environment.
    using _find = spyOn(scheduler, "find").mockResolvedValue({
        id: 1, chatId: 42, kind: "prompt", message: "Daily", cron: "0 8 * * *",
        scheduledFor: "2027-01-10T07:00:00.000Z", sent: false, failures: 0, created: null, resultHistoryId: null,
    });
    const update = { action: "update", type: "reminder", id: 1, message: "Changed" } as const;
    expect(await taskToolApproval.manageCronJobs(update)).toMatchObject({ type: "denied" });

    expect(taskToolApproval.db_crud({ operation: "update", table: "friends", data: { id: 1, approved: true } }))
        .toBe("user-approval");
    expect(taskToolApproval.sendMessageToFriend).toBe(ownerToolApproval.sendMessageToFriend);
});
