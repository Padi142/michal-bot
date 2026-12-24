import { Cron } from "croner";
import { eq } from "drizzle-orm";
import { db } from "./db/client";
import { scheduledMessages } from "./db/schema";
import { getOwnerChatId, sendTextToOwner } from "./telegram";
import { formatViennaTime } from "./time_utils";

const RETRY_DELAY_MS = 60_000;

// Active jobs by scheduled message ID.
const activeJobs = new Map<number, Cron>();

/** Stores a reminder for the owner and schedules its delivery. */
export async function scheduleMessage(message: string, scheduledFor: Date) {
    const [record] = await db.insert(scheduledMessages).values({
        chatId: Number(getOwnerChatId()),
        message,
        scheduledFor: scheduledFor.toISOString(),
    }).returning();

    scheduleJob(record!.id, message, scheduledFor);
    return record!;
}

export async function cancelScheduledMessage(id: number): Promise<boolean> {
    activeJobs.get(id)?.stop();
    activeJobs.delete(id);

    const [deleted] = await db.delete(scheduledMessages)
        .where(eq(scheduledMessages.id, id))
        .returning();
    return deleted !== undefined;
}

export async function getPendingScheduledMessages() {
    return db.select().from(scheduledMessages)
        .where(eq(scheduledMessages.sent, false));
}

function scheduleJob(id: number, message: string, fireAt: Date) {
    // Reminders missed while the bot was down go out immediately.
    if (fireAt <= new Date()) {
        void deliver(id, message);
        return;
    }
    activeJobs.set(id, new Cron(fireAt, () => deliver(id, message)));
    console.log(`Scheduled message id=${id} for ${formatViennaTime(fireAt)}`);
}

/** Marks a reminder as sent only once Telegram has accepted it, and retries otherwise. */
async function deliver(id: number, message: string) {
    activeJobs.delete(id);
    try {
        await sendTextToOwner(`⏰ Reminder: ${message}`);
    } catch (error) {
        console.error(`Could not send scheduled message id=${id}; retrying in a minute:`, error);
        scheduleJob(id, message, new Date(Date.now() + RETRY_DELAY_MS));
        return;
    }

    try {
        await db.update(scheduledMessages)
            .set({ sent: true })
            .where(eq(scheduledMessages.id, id));
    } catch (error) {
        console.error(`Sent scheduled message id=${id} but could not record it:`, error);
    }
}

/** Loads every pending reminder. Call once on startup. */
export async function initializeScheduler() {
    const pending = await getPendingScheduledMessages();
    for (const { id, message, scheduledFor } of pending) {
        scheduleJob(id, message, new Date(scheduledFor));
    }
    console.log(`Scheduler initialized with ${pending.length} pending message(s).`);
}
