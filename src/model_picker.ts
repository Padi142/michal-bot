import { InlineKeyboard } from "gramio";

const PREFIX = "model:";
/** Telegram rejects a button whose callback data is longer than this. */
const MAX_CALLBACK_BYTES = 64;

/** One button per model, two to a row, with the current one checked. Leaves out names too long for a button. */
export function modelPicker({ current, models }: { current: string; models: string[] }): InlineKeyboard {
    const keyboard = new InlineKeyboard().columns(2);
    for (const name of models) {
        if (Buffer.byteLength(PREFIX + name) <= MAX_CALLBACK_BYTES) {
            keyboard.text(name === current ? `✓ ${name}` : name, PREFIX + name);
        }
    }
    return keyboard;
}

/** The model a picker button stands for, or nothing if the button belongs to something else. */
export const parseModelCallback = (data: string): string | undefined =>
    data.startsWith(PREFIX) ? data.slice(PREFIX.length) : undefined;
