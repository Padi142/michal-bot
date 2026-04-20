# Michal Bot 

A Telegram personal assistant bot built with Bun and TypeScript. The bot has an owner mode with full tool access and a guest mode for friends, including friend approval, requests, reminders, image OCR, web search, and database-backed lists.

## Major Libraries

- `bun` - JavaScript runtime used to run the bot and package scripts.
- `gramio` - Telegram bot framework.
- `ai` - Vercel AI SDK used for model calls and tool definitions.
- `@exalabs/ai-sdk` - Web search tool integration.
- `@e2b/code-interpreter` - Sandboxed code execution tool.
- `drizzle-orm` and `drizzle-kit` - Database ORM and migration tooling.
- `croner` - Scheduling reminders and pending Telegram messages.

## Database

The project uses **Turso**, a hosted LibSQL-compatible SQLite database. Drizzle is configured with the `turso` dialect in `drizzle.config.ts`, and the runtime database client is defined in `src/db/client.ts`.

The schema lives in `src/db/schema.ts` and currently includes tables for:

- `debtors`
- `video_ideas`
- `todos`
- `friends`
- `what_friends_want_from_me`
- `scheduled_messages`
- `fridge_items`

## Environment Setup

Create a `.env` file in the project root:

```bash
BOT_TOKEN=your_telegram_bot_token
OWNER_CHAT_ID=your_telegram_chat_id

TURSO_DATABASE_URL=libsql://your-database.turso.io
TURSO_AUTH_TOKEN=your_turso_auth_token

MISTRAL_API_KEY=your_mistral_api_key
DEFAULT_MODEL=mistral-large-latest

# Required only when using these tools/providers:
OPENROUTER_API_KEY=your_openrouter_api_key
E2B_API_KEY=your_e2b_api_key
EXA_API_KEY=your_exa_api_key

# Optional owner conversation history size, defaults to 12.
OWNER_CONTEXT_SIZE=12
```

`BOT_TOKEN` and `OWNER_CHAT_ID` are required for Telegram. `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` are required by both the running bot and Drizzle database commands. `MISTRAL_API_KEY` is required for the default Mistral models.

## Install and Run

Install dependencies:

```bash
bun install
```

Start the bot in watch mode:

```bash
bun run dev
```

## Database Commands

Generate migrations from schema changes:

```bash
bun run db:generate
```

Apply migrations:

```bash
bun run db:migrate
```

Push schema changes directly during development:

```bash
bun run db:push
```

Open Drizzle Studio:

```bash
bun run db:studio
```
