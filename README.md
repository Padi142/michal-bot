# Michal Bot 

A Telegram personal assistant bot built with Bun and TypeScript. The bot has an owner mode with full tool access and a guest mode for friends, including friend approval, requests, reminders, image OCR, web search, and database-backed lists.

## Major Libraries

- `bun` - JavaScript runtime used to run the bot and package scripts.
- `gramio` - Telegram bot framework.
- `ai` - Vercel AI SDK used for model calls and tool definitions.
- `@exalabs/ai-sdk` - Web search tool integration.
- `@e2b/code-interpreter` - Sandboxed code execution tool.
- `drizzle-orm` and `drizzle-kit` - Database ORM and migration tooling.
- `croner` - Scheduling reminders and automations.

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
- `tool_approvals`
- `pi_questions`

The bot applies committed migrations on startup.

## Approvals

Some actions pause until the owner taps Approve or Deny in Telegram: messaging a friend, deleting any record, changing the `friends` table (which includes approving friends), and adding, changing or removing anything scheduled except a new one-off reminder. The rules live in `ownerToolApproval` in `src/tools.ts`.

Paused runs are stored in Turso, so the buttons survive restarts. They expire after 24 hours, and only the first tap counts.

## Reminders and Automations

Ask the bot in chat to schedule something. All times are in Vienna, also when the clocks change.

- A **reminder** sends you a fixed text.
- An **automation** runs a prompt through the assistant and sends you its reply. If there is nothing worth telling, it stays silent.

Both run once or repeat on a cron expression. Automations take their turn with your chat messages and start without the chat's history, but you can ask about their results afterwards. They go through the same approvals as a chat message.

- Runs missed while the bot was down happen once on startup, however many were missed.
- A failed automation is retried after 1, 5 and 30 minutes. If it still fails, the bot pauses it and tells you. Ask the bot to resume it.
- A result that Telegram did not accept is kept and sent again every minute.

The morning brief lists fridge items that expire within three days, open todos, unpaid debts, today's reminders and open requests from friends. It is off by default:

- `/brief 08:00` turns it on or changes the time
- `/brief off` turns it off
- `/brief` shows whether it is on

## Environment Setup

Create a `.env` file in the project root:

```bash
BOT_TOKEN=your_telegram_bot_token
OWNER_CHAT_ID=your_telegram_chat_id
# Optional for a private owner chat (defaults to OWNER_CHAT_ID).
# Required when OWNER_CHAT_ID points to a group.
OWNER_USER_ID=your_telegram_user_id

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

# Pi ask_user Telegram relay (disabled by default)
PI_ASK_USER_ENABLED=false
PI_ASK_USER_RELAY_TOKEN=generate-a-strong-random-secret-at-least-32-characters
PI_ASK_USER_HOST=0.0.0.0
PI_ASK_USER_PORT=3000
PI_ASK_USER_EXPIRY_HOURS=24
PI_ASK_USER_RETENTION_HOURS=168
```

`BOT_TOKEN` and `OWNER_CHAT_ID` are required for Telegram. `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` are required by both the running bot and Drizzle database commands. `MISTRAL_API_KEY` is required for the default Mistral models.

## Pi `ask_user` Telegram Relay

When enabled, the bot exposes the authenticated Pi relay protocol on port
`3000`, sends questions to the owner chat with inline buttons, accepts explicit
custom-answer replies, and stores the complete lifecycle in Turso.

Questions, answers, cancellation tombstones, Telegram delivery retries, expiry, and stale
keyboard cleanup therefore survive container restarts.

Configure the Pi machine with the same secret:

```bash
ASK_USER_RELAY_URL=http://your-coolify-host-tailnet-name:3000
ASK_USER_RELAY_TOKEN=the-same-value-as-PI_ASK_USER_RELAY_TOKEN
ASK_USER_REMOTE_DELAY_MS=300000
```

Generate a relay secret with at least 32 characters, for example:

```bash
openssl rand -hex 32
```

The unauthenticated `GET /healthz` route is available for a Coolify health
check. All `/v1/pi/questions` routes require the bearer token.

### Coolify and Tailscale

- Run exactly one container replica. The existing GramIO bot uses Telegram
  long polling, which must have a single active consumer.
- Keep `PI_ASK_USER_HOST=0.0.0.0` inside the container and expose container
  port `3000` to the Coolify host.
- Do not attach a public domain to this port. Reach it through the server's
  Tailscale name or address.
- Restrict host firewall rules and Tailscale ACLs so only the Pi machine can
  reach port `3000`. The bearer token remains required.
- If Coolify's proxy is used instead of a directly published port, bind that
  route only to the tailnet.
- Use `/healthz` as the HTTP health-check path.

Plain HTTP is suitable over Tailscale because the tailnet encrypts the
connection. Tailnet-only HTTPS is also supported without application changes.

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
