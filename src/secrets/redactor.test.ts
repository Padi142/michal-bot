import { expect, test } from "bun:test";
import { createRedactor } from "./redactor";

const SECRET = "DUMMY p@ss/w&rd+1é";
const bytes = Buffer.from(SECRET);

function setup(...values: string[]) {
    const redactor = createRedactor();
    redactor.add(...values);
    return redactor;
}

test.each([
    ["as it is", SECRET],
    ["in capitals", SECRET.toUpperCase()],
    ["in an address", encodeURIComponent(SECRET)],
    ["in a form", new URLSearchParams({ a: SECRET }).toString()],
    ["in JSON", JSON.stringify({ a: SECRET })],
    ["in HTML", Bun.escapeHTML(SECRET)],
    ["in hex", bytes.toString("hex")],
    ["in Base64", bytes.toString("base64")],
    ["in Base64url", bytes.toString("base64url")],
    ["in a Basic header", Buffer.from(`bob:${SECRET}`).toString("base64")],
    ["in a longer Basic header", Buffer.from(`robert:${SECRET}:x`).toString("base64")],
    ["spread out", [...SECRET].join(" ")],
    ["across lines", [...SECRET].join("\n- ")],
])("finds a value %s", (_, text) => {
    const { hide, isIn } = setup(SECRET);
    const shown = hide(`before ${text} after`);
    expect(shown).not.toContain(text);
    expect(isIn(shown)).toBe(false);
    expect(shown).toMatch(/hidden|Not shown/);
});

test("leaves other text alone", () => {
    const { hide } = setup(SECRET, "anna");
    expect(hide("A nice shop - an nasty rat")).toBe("A nice shop - an nasty rat");
    expect(createRedactor().hide("anything")).toBe("anything");
});

test("finds a code with a gap in it", () => {
    expect(setup("123456").hide("Your code 123 456 is wrong")).not.toContain("123 456");
});

test("hides the start of a value where the text was shortened", () => {
    expect(setup("DUMMY-long-password").hide('"Hello DUMMY-long-pa…" (button)')).toBe('"Hello [hidden]…" (button)');
});
