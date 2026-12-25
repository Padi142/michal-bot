import { tool, type ModelMessage } from "ai";
import { z } from "zod";
import { askAfterOutsideContent } from "./outside_content";
import type { Scheduler } from "./scheduler";
import { describeSchedule, formatViennaTime, parseRelativeTime, parseSchedule } from "./time_utils";

const inputSchema = z.object({
    action: z.enum(["add", "update", "remove", "list"]).describe("The action to perform. Updating a paused automation also resumes it."),
    type: z.enum(["reminder", "prompt"]).default("reminder").describe("For 'add'. A reminder sends its message to the owner as it is. A prompt is an automation: you run the message as instructions at that time and the owner gets your reply."),
    message: z.string().optional().describe("The reminder text or the prompt. Required for 'add'. A prompt runs without this chat's history, so it must be complete on its own."),
    scheduledTime: z.string().optional().describe("Required for 'add'. For one run, an ISO datetime (e.g., '2026-01-17T09:00:00') or relative time (e.g., 'in 2 hours'). To repeat, a cron expression (e.g., '0 8 * * 1-5' for weekdays at 08:00)."),
    id: z.number().optional().describe("The ID to update or remove."),
});

type ManageCronJobsInput = z.infer<typeof inputSchema>;

/** Creates `manageCronJobs` with its approval rule and the description the owner sees when asked. */
export function createAutomationTool(
    scheduler: Pick<Scheduler, "list" | "find" | "save" | "remove">,
    now = () => new Date(),
) {
    /** Works out what a call comes down to, or throws if it's invalid. Approval, description and execution share it. */
    async function plan({ action, type, message, scheduledTime, id }: ManageCronJobsInput) {
        if (action === "add") {
            if (!message || !scheduledTime) {
                throw new Error("Both 'message' and 'scheduledTime' are required for 'add'.");
            }
            return { id: undefined, kind: type, message, ...parseSchedule(scheduledTime, now()) };
        }

        const current = id === undefined ? undefined : await scheduler.find(id);
        if (!current) {
            throw new Error(`Nothing is scheduled with the ID ${id}.`);
        }
        if (action === "remove") {
            return { ...current, nextRun: new Date(current.scheduledFor) };
        }
        if (current.kind === "brief") {
            throw new Error("Only the owner can change the morning brief, with the /brief command.");
        }
        return {
            id: current.id,
            kind: current.kind,
            message: message || current.message,
            ...parseSchedule(scheduledTime || current.cron || current.scheduledFor, now()),
        };
    }

    const manageCronJobs = tool({
        description: "Add, update, remove, or list the owner's reminders and automations. Times are in Vienna local time. After a change, tell the owner when it runs next.",
        inputSchema,
        execute: async (input) => {
            if (input.action === "list") {
                return (await scheduler.list()).map(({ id, kind, message, cron, scheduledFor, paused }) => ({
                    id,
                    type: kind,
                    message,
                    cron,
                    nextRun: paused ? "paused after repeated failures" : formatViennaTime(new Date(scheduledFor)),
                }));
            }

            const planned = await plan(input);
            if (input.action === "remove") {
                await scheduler.remove(planned.id!);
                return { removed: planned.id };
            }
            const { id } = await scheduler.save(planned, planned.id);
            return { id, schedule: describeSchedule(planned) };
        },
    });

    /**
     * Someone else's text must not be able to set up something that keeps running, or to remove anything.
     * Listing and plain one-off reminders are harmless, so those never need a tap.
     */
    async function approval(input: ManageCronJobsInput, run: { messages: ModelMessage[] }) {
        if (input.action === "list") {
            return undefined;
        }
        try {
            const { kind, cron } = await plan(input);
            return input.action === "add" && kind === "reminder" && !cron
                ? undefined
                : askAfterOutsideContent(input, run);
        } catch (error) {
            // Don't bother the owner with a call that can't work.
            const reason = error instanceof Error ? error.message : String(error);
            return { type: "denied" as const, reason: `The call is invalid, so the owner was not asked. ${reason}` };
        }
    }

    async function describe(input: unknown): Promise<string> {
        const { action, scheduledTime = "", ...rest } = inputSchema.parse(input);
        const planned = await plan({ action, scheduledTime, ...rest });
        const isReminder = planned.kind === "reminder";
        return [
            `${action[0]!.toUpperCase()}${action.slice(1)} ${isReminder ? "reminder" : "automation"}${planned.id ? ` ${planned.id}` : ""}:`,
            describeSchedule(planned),
            parseRelativeTime(scheduledTime) && "The time counts from when you approve.",
            `${isReminder ? "Text" : "Prompt"}:\n${planned.message}`,
        ].filter(Boolean).join("\n");
    }

    return { manageCronJobs, approval, describe };
}

/**
 * Lets an automation run end without a message. A tool call can't be confused with, or hidden in,
 * a real reply, unlike a magic word in the text.
 */
export const nothingToReport = tool({
    description: "Ends a scheduled automation run without sending the owner anything. Only for scheduled runs, never in a normal chat.",
    inputSchema: z.object({}),
    execute: async () => ({ done: true }),
});

export function calledNothingToReport(messages: ModelMessage[]): boolean {
    return messages.some((message) =>
        message.role === "assistant"
        && typeof message.content !== "string"
        && message.content.some((part) => part.type === "tool-call" && part.toolName === "nothingToReport"));
}
