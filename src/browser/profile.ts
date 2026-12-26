import type { BrowserContext } from "playwright-core";
import type { SavedSecrets, SecretScope } from "../secrets/saved";

/** Cookies and localStorage, in Playwright's own format. */
export type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/** What the owner's main browser keeps between launches. */
export interface SavedProfile {
    storage: StorageState;
    /** Addresses of the open tabs, in order. */
    tabs: string[];
    /** Index into `tabs` of the tab the assistant was using. */
    active: number;
}

/** Keeps the main browser's sign-ins and tabs while Chromium itself is shut down. */
export interface ProfileStore {
    load(): Promise<SavedProfile | undefined>;
    save(profile: SavedProfile): Promise<void>;
    clear(): Promise<void>;
    /** Whether it outlives a restart of the bot. */
    durable: boolean;
}

/** Without SECRETS_KEY: survives Chromium shutting down when idle, but not a restart of the bot. */
export function createMemoryProfileStore(): ProfileStore {
    let saved: SavedProfile | undefined;
    return {
        load: async () => saved,
        save: async (profile) => { saved = profile; },
        clear: async () => { saved = undefined; },
        durable: false,
    };
}

const PROFILE_SCOPE: SecretScope = { kind: "profile", origin: "browser", target: "main" };

/** Encrypted next to the saved passwords, with the same key. `/secrets` leaves it out; `/browser forget` removes it. */
export function createSavedProfileStore(saved: SavedSecrets): ProfileStore {
    return {
        async load() {
            const [json] = await saved.open(PROFILE_SCOPE) ?? [];
            return json ? JSON.parse(json) as SavedProfile : undefined;
        },
        save: (profile) => saved.save(PROFILE_SCOPE, "Browser cookies and tabs", [JSON.stringify(profile)]),
        clear: async () => { await saved.remove(PROFILE_SCOPE); },
        durable: true,
    };
}
