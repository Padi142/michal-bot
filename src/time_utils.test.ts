import { describe, expect, test } from "bun:test";
import { parseRelativeTime, parseViennaTime } from "./time_utils";

describe("parseViennaTime", () => {
    test.each([
        ["winter time", "2027-01-15T09:00:00", "2027-01-15T08:00:00.000Z"],
        ["summer time", "2027-07-01T09:00:00", "2027-07-01T07:00:00.000Z"],
        ["just before clocks go forward", "2027-03-28T01:59:00", "2027-03-28T00:59:00.000Z"],
        ["just after clocks go forward", "2027-03-28T03:00:00", "2027-03-28T01:00:00.000Z"],
        ["just after clocks go back", "2027-10-31T03:00:00", "2027-10-31T02:00:00.000Z"],
        ["no seconds", "2027-07-01T09:00", "2027-07-01T07:00:00.000Z"],
        ["an explicit offset", "2027-07-01T09:00:00+05:00", "2027-07-01T04:00:00.000Z"],
    ])("reads %s", (_name, input, expected) => {
        expect(parseViennaTime(input)?.toISOString()).toBe(expected);
    });

    test.each(["tomorrow", "2027-13-01T09:00:00"])("rejects %s", (input) => {
        expect(parseViennaTime(input)).toBeNull();
    });
});

test("parseRelativeTime adds to the current time", () => {
    const now = new Date("2027-01-15T08:00:00Z");
    expect(parseRelativeTime("in 1.5 hours", now)?.toISOString()).toBe("2027-01-15T09:30:00.000Z");
    expect(parseRelativeTime("soon", now)).toBeNull();
    expect(parseRelativeTime("in 9999999999 years", now)).toBeNull();
});
