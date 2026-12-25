import { expect, test } from "bun:test";
import { splitMessage } from "./text_utils";

test("splitMessage keeps every chunk within the limit without losing words", () => {
    const text = Array.from({ length: 2_000 }, (_, index) => `word${index}`).join(" ");
    const chunks = splitMessage(text);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 4_096)).toBe(true);
    expect(chunks.join(" ")).toBe(text);
});

test("splitMessage doesn't cut an emoji in half", () => {
    const chunks = splitMessage("🧀".repeat(10), 5);

    expect(chunks.join("")).toBe("🧀".repeat(10));
    expect(chunks.every((chunk) => chunk.isWellFormed())).toBe(true);
});
