import { expect, test } from "bun:test";
import { modelPicker, parseModelCallback } from "./model_picker";

test("lists the models two to a row, checks the current one, and skips names too long for a button", () => {
    const tooLong = `chatgpt:${"x".repeat(60)}`;
    const keyboard = modelPicker({
        current: "mistral-large-latest",
        models: ["chatgpt:gpt-x", tooLong, "mistral-large-latest", "magistral-medium-latest"],
    });
    const rows = keyboard.build().inline_keyboard;
    expect(rows.map((row) => row.map(({ text }) => text))).toEqual([
        ["chatgpt:gpt-x", "✓ mistral-large-latest"],
        ["magistral-medium-latest"],
    ]);
    const data = rows.flat().map((button) => "callback_data" in button ? button.callback_data : undefined);
    expect(data.map((value) => value && parseModelCallback(value))).toEqual([
        "chatgpt:gpt-x", "mistral-large-latest", "magistral-medium-latest",
    ]);
    expect(parseModelCallback("apr:123:y")).toBeUndefined();
});
