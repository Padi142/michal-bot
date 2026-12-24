import { Cron } from "croner";

export const TIME_ZONE = "Europe/Vienna";

const UNIT_MS = {
    second: 1_000,
    minute: 60_000,
    hour: 3_600_000,
    day: 86_400_000,
    week: 7 * 86_400_000,
    month: 30 * 86_400_000,
    year: 365 * 86_400_000,
};

export function formatViennaTime(date: Date): string {
    return date.toLocaleString("en-GB", { timeZone: TIME_ZONE, dateStyle: "full", timeStyle: "short" });
}

export function parseRelativeTime(input: string, now = new Date()): Date | null {
    const match = input.toLowerCase().trim()
        .match(/^in\s+(\d+(?:\.\d+)?)\s+(second|minute|hour|day|week|month|year)s?$/);
    if (!match) {
        return null;
    }
    const unit = match[2] as keyof typeof UNIT_MS;
    const date = new Date(now.getTime() + Number(match[1]) * UNIT_MS[unit]);
    // Too far away for a date.
    return Number.isNaN(date.getTime()) ? null : date;
}

/** Vienna's UTC offset at a given instant, which changes with daylight saving time. */
function viennaOffsetMs(instant: number): number {
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat("en-US", {
            timeZone: TIME_ZONE,
            hourCycle: "h23",
            year: "numeric",
            month: "numeric",
            day: "numeric",
            hour: "numeric",
            minute: "numeric",
            second: "numeric",
        }).formatToParts(instant).map(({ type, value }) => [type, Number(value)]),
    );
    const wallClock = Date.UTC(
        parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!,
    );
    return wallClock - Math.floor(instant / 1_000) * 1_000;
}

/** Parses an ISO datetime. Without an explicit offset, it is read as Vienna wall-clock time. */
export function parseViennaTime(input: string): Date | null {
    const match = input.trim().match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:\d{2})?$/);
    if (!match) {
        return null;
    }

    const instant = Date.parse(`${match[1]}${match[2] ?? "Z"}`);
    if (Number.isNaN(instant)) {
        return null;
    }
    if (match[2]) {
        return new Date(instant);
    }

    // The first guess can land on the wrong side of a clock change, so resolve the offset twice.
    const guess = instant - viennaOffsetMs(instant);
    return new Date(instant - viennaOffsetMs(guess));
}

/** The calendar date in Vienna as YYYY-MM-DD, optionally some days later. */
export function viennaDate(date: Date, addDays = 0): string {
    const today = date.toLocaleDateString("sv-SE", { timeZone: TIME_ZONE });
    return new Date(Date.parse(today) + addDays * UNIT_MS.day).toISOString().slice(0, 10);
}

/** The next runs of a cron expression, strictly after the given time. */
export function nextRuns(cron: string, count: number, after: Date): Date[] {
    return new Cron(cron, { timezone: TIME_ZONE }).nextRuns(count, after);
}

/** Reads a relative time, an ISO datetime or a cron expression. Throws if it would never run. */
export function parseSchedule(input: string, now = new Date()): { cron: string | null; nextRun: Date } {
    const once = parseRelativeTime(input, now) ?? parseViennaTime(input);
    if (once) {
        if (once <= now) {
            throw new Error(`${formatViennaTime(once)} is in the past.`);
        }
        return { cron: null, nextRun: once };
    }

    // Croner also accepts dates, but cron expressions never contain a colon.
    const [nextRun] = input.includes(":") ? [] : nextRuns(input, 1, now);
    if (!nextRun) {
        throw new Error(`Invalid schedule: ${input}. Use an ISO datetime, a relative time such as 'in 2 hours', or a cron expression that still has runs ahead.`);
    }
    return { cron: input, nextRun };
}

export function describeSchedule({ cron, nextRun }: ReturnType<typeof parseSchedule>): string {
    if (!cron) {
        return `Runs once: ${formatViennaTime(nextRun)}`;
    }
    const runs = [nextRun, ...nextRuns(cron, 2, nextRun)];
    return [
        `Repeats: ${new Cron(cron).describe()} (${cron})`,
        `Next runs:\n${runs.map((run) => `- ${formatViennaTime(run)}`).join("\n")}`,
    ].join("\n");
}
