import { expect, test } from "bun:test";

// The module connects to these on import. Nothing here makes a request.
Bun.env.BOT_TOKEN ||= "1:test";
Bun.env.TURSO_DATABASE_URL ||= "file::memory:";
const { ownerToolApproval } = await import("./tools");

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

test("workspace tools are registered on ownerTools with validation approvals", async () => {
    const { ownerTools } = await import("./tools");
    expect("listWorkspaces" in ownerTools).toBe(true);
    expect("getWorkspace" in ownerTools).toBe(true);
    expect("searchWorkspaces" in ownerTools).toBe(true);
    expect("manageWorkspace" in ownerTools).toBe(true);
    expect("manageWorkspaceItems" in ownerTools).toBe(true);
    expect("manageWorkspace" in ownerToolApproval).toBe(true);
    expect("manageWorkspaceItems" in ownerToolApproval).toBe(true);
});
