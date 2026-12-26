import { describe, expect, test } from "bun:test";
import { isCalendarDay, isCookieRefusal, isFilterForm, isLookupButton, isRoutineInput, type FieldFacts, type FormFacts } from "./routine";

const field = (type: string, name: string, hint = ""): FieldFacts => ({ type, names: name ? [name] : [], hint, isSensitive: false });
const form = (buttons: string[], ...fields: FieldFacts[]): FormFacts => ({ isGet: true, fields, buttons: buttons.map((name) => [name]) });
const checkIn = field("date", "Check-in");

describe("inputs", () => {
    test.each([
        field("date", "Move-in", "rp-movein"),
        field("date", "", "checkInDate"),
        field("date", "Datum příjezdu"),
        field("date", "Data de entrada"),
        field("date", "Anreise"),
        field("select-one", "Stay"),
        field("select-one", "Sort by"),
        field("number", "Guests"),
        field("range", "Max price"),
    ])("%o is routine", (input) => {
        expect(isRoutineInput(input, undefined, "2027-02-06")).toBe(true);
    });

    test.each([
        field("date", "Date"),
        field("date", ""),
        field("date", "Date of birth"),
        field("date", "Datum narození"),
        field("date", "Card expiry"),
        field("date", "Payment date for your stay"),
        field("date", "Check-in", "passport_expiry"),
        field("number", "Amount"),
        field("number", "Your bid (min price 10)"),
        field("textarea", "Notes about your stay"),
        field("email", "Guest"),
        field("tel", "Guest"),
        field("password", "Guest"),
        field("checkbox", "Children"),
        field("select-one", "Size"),
        { ...checkIn, isSensitive: true },
    ])("%o is not", (input) => {
        expect(isRoutineInput(input, undefined, "2027-02-06")).toBe(false);
    });

    test("a text field only takes something like a date", () => {
        const text = field("text", "Check-in");
        expect(isRoutineInput(text, undefined, "6 February 2027")).toBe(true);
        expect(isRoutineInput(text, undefined, "bob@example.com 1")).toBe(false);
        expect(isRoutineInput(text, undefined, "Please call me")).toBe(false);
        expect(isRoutineInput(text, undefined, `My number is ${"1".repeat(40)}`)).toBe(false);
    });

    test("a form that posts, or takes personal data, asks about its dates too", () => {
        expect(isRoutineInput(checkIn, form(["Continue"], checkIn), "2027-02-06")).toBe(true);
        expect(isRoutineInput(checkIn, { ...form(["Search"], checkIn), isGet: false }, "2027-02-06")).toBe(false);
        expect(isRoutineInput(checkIn, form(["Search"], checkIn, field("text", "Your name")), "2027-02-06")).toBe(false);
        expect(isRoutineInput(checkIn, form(["Search"], checkIn, field("textarea", "")), "2027-02-06")).toBe(false);
    });
});

test("only a form that clearly looks something up may be sent", () => {
    expect(isFilterForm(form(["Search"], checkIn, field("text", "City")))).toBe(true);
    expect(isFilterForm(form(["Check availability"], checkIn))).toBe(true);
    for (const button of ["Book now", "Continue", "Pay", ""]) {
        expect(isFilterForm(form([button], checkIn))).toBe(false);
    }
    expect(isFilterForm(form([], checkIn))).toBe(false);
    expect(isFilterForm(form(["Search", "Reserve"], checkIn))).toBe(false);
    expect(isFilterForm(form(["Search"], field("text", "City")))).toBe(false);
    expect(isFilterForm(form(["Search"], checkIn, field("checkbox", "Subscribe to our newsletter")))).toBe(false);
});

test("refusing optional cookies needs no tap, but accepting them or rejecting anything else does", () => {
    for (const name of ["Reject all", "Reject All Cookies", "Odmítnout vše", "Alle ablehnen", "Tout refuser", "Rejeitar tudo", "Decline optional cookies",
        "Only necessary", "Use necessary cookies only", "Accept only essential cookies", "Pouze nezbytné", "Continue without accepting"]) {
        expect([name, isCookieRefusal([name])]).toEqual([name, true]);
    }
    for (const name of ["Accept all", "Reject", "Decline", "Reject invitation", "Reject all changes", "Deny access", "Necessary for booking", "Manage options", ""]) {
        expect([name, isCookieRefusal([name])]).toEqual([name, false]);
    }
});

test("a button has to say that it looks something up, and nothing else", () => {
    for (const name of ["Search", "Check availability", "Show 24 results", "Apply filters", "Vyhledat", "Next month"]) {
        expect([name, isLookupButton([name])]).toEqual([name, true]);
    }
    for (const name of ["", "Apply", "Update", "Check in", "Reset", "Reserve", "Search and book", "Show interest", "Confirm dates", "Accept"]) {
        expect([name, isLookupButton([name])]).toEqual([name, false]);
    }
    expect(isLookupButton(["›", "Next month"])).toBe(true);
    expect(isLookupButton(["›"])).toBe(false);
    expect(isLookupButton(["Search", "Book now"])).toBe(false);
    expect(isLookupButton([])).toBe(false);
});

test("a day in a calendar isn't an appointment or a booking", () => {
    expect(isCalendarDay(["6", "Saturday, February 6, 2027. Select as check-in date"])).toBe(true);
    for (const name of ["6 February, 14:30", "Book 6 February", "Cancel 6 February", "Notes"]) {
        expect([name, isCalendarDay([name])]).toEqual([name, false]);
    }
});
