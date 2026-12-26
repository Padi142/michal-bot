import Sandbox, { NotFoundError } from "@e2b/code-interpreter";
import { transcribe } from "ai";
import { voiceModel } from "./models";
import { createQueue } from "./queue";

/** Turns a voice note into text. */
export type Transcribe = (audio: Buffer) => Promise<string>;

/** Sandboxes are found by this. A new SETUP leaves old ones alone, so a changed install never meets an old sandbox. */
const METADATA = { purpose: "voice-transcription", setup: "3" };
/** It pauses this long after the last note, and costs nothing while paused. */
const IDLE_MS = 10 * 60_000;
/** A paused one is deleted after this, and the next note sets it up again. */
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const SETUP_TIMEOUT_MS = 10 * 60_000;
/** Good enough for Czech, and fast on two vCPUs with int8. */
const WHISPER_MODEL = "small";

const NOTE_PATH = "/tmp/voice-note.ogg";
// The model stays loaded in the kernel, which a paused sandbox keeps, so later notes skip loading it.
const TRANSCRIBE_CODE = `
try:
    whisper
except NameError:
    from faster_whisper import WhisperModel
    whisper = WhisperModel("${WHISPER_MODEL}", device="cpu", compute_type="int8")
segments, _ = whisper.transcribe("${NOTE_PATH}", beam_size=1, vad_filter=True)
print("".join(segment.text for segment in segments).strip())
`;

/**
 * faster-whisper in an E2B sandbox, for when there's no Mistral key: a ChatGPT plan takes no audio. The sandbox
 * installs it once and pauses between notes. It's found by its metadata, so restarts and deploys reuse it.
 */
export function createE2bTranscriber(apiKey: string): Transcribe {
    // One note at a time, so that two can't each set up a sandbox.
    const inTurn = createQueue();

    async function acquire(): Promise<Sandbox> {
        const [existing] = await Sandbox.list({ apiKey, query: { metadata: METADATA, state: ["running", "paused"] } }).nextItems();
        if (existing) {
            try {
                return await Sandbox.connect(existing.sandboxId, { apiKey, timeoutMs: IDLE_MS });
            } catch (error) {
                if (!(error instanceof NotFoundError)) {
                    throw error;
                }
            }
        }
        const sandbox = await Sandbox.create({
            apiKey,
            timeoutMs: IDLE_MS,
            lifecycle: { onTimeout: "pause", pausedRetentionMs: RETENTION_MS },
            metadata: METADATA,
        });
        try {
            // faster-whisper still passes metadata_errors to PyAV, which PyAV 14 removed.
            await sandbox.commands.run(`pip install -q faster-whisper "av<14"`, { timeoutMs: SETUP_TIMEOUT_MS });
            return sandbox;
        } catch (error) {
            await sandbox.kill().catch(() => {});
            throw error;
        }
    }

    return (audio) => inTurn(async () => {
        const sandbox = await acquire();
        await sandbox.files.write(NOTE_PATH, audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength) as ArrayBuffer);
        const run = await sandbox.runCode(TRANSCRIBE_CODE, { language: "python", timeoutMs: SETUP_TIMEOUT_MS });
        if (run.error) {
            throw new Error(`The voice note could not be transcribed: ${run.error.name}: ${run.error.value.slice(0, 200)}`);
        }
        return run.logs.stdout.join("").trim();
    });
}

let e2bTranscriber: Transcribe | undefined;

/** Mistral's Voxtral with a Mistral key, otherwise faster-whisper in E2B. Throws when neither key is set. */
export const transcribeVoiceNote: Transcribe = async (audio) => {
    if (Bun.env.MISTRAL_API_KEY?.trim()) {
        return (await transcribe({ model: voiceModel, audio })).text;
    }
    const e2bKey = Bun.env.E2B_API_KEY?.trim();
    if (!e2bKey) {
        throw new Error("Voice notes need MISTRAL_API_KEY or E2B_API_KEY, and neither is set.");
    }
    e2bTranscriber ??= createE2bTranscriber(e2bKey);
    return e2bTranscriber(audio);
};
