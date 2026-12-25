import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
    out: './drizzle',
    schema: './src/db/schema.ts',
    dialect: 'turso',
    // The search indexes are hand-written SQL that push would otherwise drop as unknown.
    tablesFilter: [
        '!owner_messages_fts*',
        '!workspaces_fts*',
        '!workspace_notes_fts*',
        '!workspace_sources_fts*',
        '!workspace_next_steps_fts*',
    ],
    dbCredentials: {
        url: process.env.TURSO_DATABASE_URL!,
        authToken: process.env.TURSO_AUTH_TOKEN!,
    },
});
