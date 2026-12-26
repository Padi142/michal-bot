# Cinkacka Bot - Agent Instructions

## Commands

### Development
- `bun run dev` - Start development server with watch mode (hot reload)
- `bun run <script>` - Run any package.json script

### Database (Drizzle ORM)
- `bun run db:generate` - Generate migration files from schema changes
- `bun run db:migrate` - Apply migrations to the database
- `bun run db:push` - Push schema directly to database (for dev)
- `bun run db:studio` - Open Drizzle Studio for database inspection

### Testing
- `bun test` - Run all tests (`bun test <file>` for one)
- `bun run typecheck` - Check types
- Pass the database, Telegram and model in as dependencies so tests can use an in-memory database and `MockLanguageModelV4`. See `src/approvals.test.ts`.

## Code Style

### Imports
- Use ES modules: `import { x } from "package"`
- Local modules use relative paths: `import { x } from "./file"`
- Bun loads `.env` by itself; only `drizzle.config.ts` needs dotenv
- Group imports: external packages first, then local modules

### TypeScript
- Strict mode enabled with `noUncheckedIndexedAccess` and `noImplicitOverride`
- Use `int({ mode: 'boolean' })` for Drizzle boolean fields
- Avoid `any` and type assertions; prefer inferred types
- Non-null assertions (`!`) used for guaranteed values like env vars

### Formatting
- 4-space indentation
- Semicolons always used
- Trailing commas in multi-line objects, arrays, function calls
- Consistent spacing: space after keywords, around operators

### Naming Conventions
- Variables/functions: `camelCase`
- Types/interfaces: `PascalCase`
- Database tables: `snake_case` (e.g., `video_ideas`)
- Schema exports: `PascalCase` mapping to tables (e.g., `videoIdeas`)
- Tool functions: `camelCase` starting with action (e.g., `getDbSchema`)

### Error Handling
- Always wrap async operations in try-catch blocks
- Extract error messages: `error instanceof Error ? error.message : String(error)`
- Log errors: `console.error("Context:", error)`
- Return error objects: `{ error: string }` pattern
- Fail gracefully: continue execution or return meaningful errors

### Comments
- Use JSDoc-style comments for complex functions
- Keep comments concise and explanatory
- Comment "why" not "what"

### Project Architecture

#### Bot Structure
- Two bot modes: owner (full access) and guest (limited access)
- Owner bot: AI-powered assistant with tools, voice notes, photos, code execution
- Guest bot: Limited functionality based on friend approval status
- `src/telegram.ts` owns the `bot` instance, sending, and the owner checks; `src/index.ts` only wires handlers
- Guest tools are created per guest in `src/guest_tools.ts`. Identity always comes from Telegram, never from model input

#### Media
- `readMessage` in `src/media.ts` turns a message with a voice note or photo into text, plus a base64 image if the model can see it
- Images reach the model through `withImage` for one run only; the history stores text. Paused runs are saved as JSON, so never put a `Buffer` in a message
- Telegram file URLs contain the bot token, and Bun's network errors include the URL. Don't log or rethrow them

#### Approvals
- `ownerToolApproval` in `src/tools.ts` decides which tool calls need the owner's tap
- Only tools that contact someone else (`sendMessageToFriend`), change permissions (`friends` table writes) or could commit the owner to something on a website ask for approval; everything else auto-approves to avoid friction. Approval-gated tools need a case in `describeToolCall`
- `src/approvals.ts` pauses the run in `tool_approvals` and resumes it after the decision

#### Background tasks
- `src/background_tasks.ts` has the queue, limits, states and tools. `taskAgent` in `src/main_bot.ts` runs the agent and is passed to `backgroundTasks.start()`, because importing it would be circular
- `src/task_board.ts` keeps the pinned message that lists unfinished tasks, fed by `onProgress`. Their progress is kept in memory and updated in `change`, so every state change has to go through it. The message ID is in `task_board`, so a restart can remove it
- Tasks run outside the `inOrder` queue of the owner's turns, so the chat goes on. Only `remember`, which adds a report to the history, takes a turn in it
- Change a task's state only with `change`, which checks the state it starts from. That is what keeps a cancelled task from being resumed or reported as done
- `startedAt` means that work may have been done. Never start such a task over; a restart marks it as `interrupted`
- `report` is what the owner still has to be told, saved in the same write as the outcome. `scheduler.deliver` keeps it if Telegram is down
- Runs nobody is watching get `unattendedTools`, without the tools that start tasks, and tasks also get `taskToolApproval`. Add a tool that starts more runs only to `ownerTools`
- Keep the table out of `assistantTables`: `db_crud` would bypass the states

#### Watches
- `src/watches.ts` has the schedule, states and tool, `src/watch_probes.ts` the checks. To watch something new, add a schema to `watchTarget` and its check to `createProbe`
- A probe must be cheap, change nothing, and never call a model. Tools that the model picks need `readOnlyHint`; tools a probe picks itself don't. Throw an error for a result that isn't understood, never report it as success
- In T3 Code, a run that is "waiting" is only wrapping up. Whether an agent needs someone is in `pendingRequestCount`
- A watch's state only changes from "watching", with `change`. The follow-up is a background task with the watch's ID, which is unique there. So a repeated or cut-off hand-over can't trigger twice, and `start` finds ended watches without a task
- Only `nextSteps` are instructions. Results go into the prompt behind `OUTSIDE_NOTES.watch`, and the task counts as `outside`
- `manageWatches` starts more runs, so it is only in `ownerTools`. Keep the table out of `assistantTables`

#### Follow-ups
- `src/follow_ups.ts` has the daily check, the backoff, the feedback buttons and the tools `noteFollowUp` and `manageFollowUps`. `followUps.start(runAutomation)` is called in `src/index.ts` next to the scheduler
- A check is an automation run of kind `followUp`, which gets `followUpTools` from `src/tools.ts`. Keep them read-only: nothing that changes anything, contacts anyone, starts runs or sends messages by itself (`runCode` does). That is why they need no approval
- It ends silently with `nothingToReport`, like an automation. Only a report is recorded with text in `follow_up_checks`, and the next check of that topic sees the last ones
- The tools are only in `ownerTools`, so follow-ups come from the owner's chat. Keep both tables out of `assistantTables`
- The next wake is not stored. `start` picks a random time in the daily window, and skips today if a check already ran

#### Memory
- `src/history.ts` stores the owner's conversation and searches it; `src/memory.ts` keeps the facts that go into every run's instructions
- Facts steer every later run. Any new tool that returns text the owner didn't write must be added to `hasReadOutsideContent` in `src/outside_content.ts`, and such text in a user message needs one of its `OUTSIDE_NOTES`. Replies that may quote it are marked in `owner_messages.outside`, so later turns know too
- Anything that makes Telegram or another server load an address the model chose can leak data. That is why link previews are off and image addresses follow the approval rule
- Never store guests' chats in these tables, and don't add the tables to `assistantTables`: `db_crud` would bypass the approval and the size limit
- `owner_messages_fts` and its triggers are hand-written SQL in the migration. Drizzle doesn't know about them, so changes to `owner_messages` that recreate the table must recreate the triggers too

#### Workspaces
- `src/workspaces.ts` provides owner-only persistent project workspaces (`workspaces`, `workspace_notes`, `workspace_sources`, `workspace_next_steps`) with `listWorkspaces`, `getWorkspace`, `searchWorkspaces`, `manageWorkspace`, and `manageWorkspaceItems`
- Keep workspace tables out of `assistantTables` so `db_crud` cannot bypass validation, FTS5 updates, or delete notices, and never expose workspace tools to guests
- Saved workspace content is treated strictly as data, never injected into `buildInstructions()`, and workspace reads/searches (plus updates/deletes of existing records) are tracked in `src/outside_content.ts`
- `workspaces_fts`, `workspace_notes_fts`, `workspace_sources_fts`, and `workspace_next_steps_fts` and their triggers are hand-written SQL in `drizzle/0007_workspaces.sql` and excluded in `drizzle.config.ts`. Deleting a workspace deletes child rows explicitly inside a transaction so FTS5 delete triggers run even when `PRAGMA foreign_keys` is off

#### MCP servers
- `src/mcp/servers.ts` holds the two tools, their approval rules and descriptions, and the saved servers. `connection.ts` talks to one server, `sign_in.ts` handles OAuth and the callback, `vault.ts` encrypts
- There are two fixed tools instead of one per remote tool, so new servers work within the same run and a paused run can always resume
- Tool definitions are saved when the owner connects a server and only change when it is connected again. Never replace them on your own, or a server could swap a description the owner accepted
- Only `McpError` messages may be shown or logged. Other errors can contain a link with a key. Whatever a server says goes through `hide` first
- Change saved secrets only with `changeSecrets`. It runs one change at a time, because a refresh token often works only once
- A sign-in address that the owner pastes is caught in `src/index.ts` before anything else sees it
- `src/mcp/test_server.ts` is a real MCP server with sign-in for tests

#### Browser
- `src/browser/egress.ts` is the SOCKS5 proxy that is the browser's only way out, `sessions.ts` starts and ends browsers, `profile.ts` keeps the main browser's cookies and tabs, `element.ts` reads an element for the rules, `routine.ts` knows routine inputs, `tools.ts` holds the tools and approval rules
- The session `main` (`MAIN_SESSION`) is the owner's persistent browser and the tools' default. It is saved after every task and when it shuts down, encrypted in `saved_secrets` with kind `profile`, which `/secrets` must leave out. `isolated: true` starts a throwaway session
- `sensitive` is only set on isolated sessions. The main browser may always be signed in, so its rule is in `planNavigate`: leaving a site that has cookies asks
- Block network access in the proxy, never with Playwright's `route`, which misses redirects, WebSockets and DNS rebinding
- An action is only `harmless` if the page's HTML says so. Anything unclear must ask. The rules run again right before acting, and the result has to equal what the owner saw (`assertAllowed`)
- `src/browser/routine.ts` has the wording of dates, filters and lookup buttons that need no tap. It is pure, so test new words in `routine.test.ts`, together with what must keep asking
- `ariaSnapshot` without `mode: "ai"` invalidates the refs of the last snapshot, so don't use it to inspect elements
- `ownerTools` and `unattendedTools` have browser tools of their own, and `describeSessions` only lists the isolated sessions its set opened. Their random ID is the only way in, so never show the chat's isolated sessions to other runs. The main browser is shared on purpose
- Refs only hold for the latest snapshot, and every tool that acts returns a new one
- A task in `sessions.use` must not close its own session, or the reason replaces its error
- Never add `--no-sandbox` or pass the bot's environment to the browser. In Docker, `docker/browser.sh` switches to the `browser` user
- `playwright-core` is external to the bundle and must match the browser in the image, so the Dockerfile installs both from the lockfile

#### Private input
- Read `docs/secrets.md` before changing anything here. `src/secrets/requests.ts` has the forms and hands values over, `server.ts` and `form.txt` are the page, `init_data.ts` checks Telegram's proof, `saved.ts` encrypts, `redactor.ts` hides values. The tools are in `src/browser/private_input.ts` and `src/secrets/keys.ts`
- Sending the form is the approval. `prepare` gets a `SecretSpec` built from real data, and `take` only gives the values if the spec is still exactly the same. Build it with the same function both times
- Never log, return or rethrow an error from code that has a value in its hands. Playwright and `fetch` quote what they were given
- Whatever leaves a browser session has to go through `session.secrets.hide`, before it is shortened. Screenshots can't be redacted, so they are refused
- Take a page's address from Playwright, never from the page: `evaluate` runs together with the page's own scripts
- A form approves one tool call. `needsForm` in the approval gate refuses calls that come together with others
- Use made-up values that start with `DUMMY` in tests

#### Streaming
- `streamTurn` in `src/streaming.ts` runs `streamText` to the end and returns the complete turn. It throws stream errors, which the SDK would otherwise hide
- Pass `openLive` only when the owner is waiting in the chat. Without it there are no drafts and nothing to stop, except for background tasks, which pass an `abortSignal`
- Give new tools a label in `toolStatus`. A slow tool should respect the `abortSignal` it receives

#### ChatGPT plan
- `src/chatgpt/session.ts` keeps the sign-in in one local file and renews it, `sign_in.ts` verifies a login, `model.ts` applies OpenAI's request rules, and `cli.ts` is the command that Docker bundles as `dist/chatgpt.js`
- OpenAI's terms forbid that anyone but the owner causes a request to the owner's account. Only `getOwnerModel` in `src/models.ts` may return a ChatGPT model, and only the owner's agent may call it
- They also require consent for background runs. `generate` in `src/main_bot.ts` counts every run without `openLive` as one
- Never put tokens in logs, errors, Telegram or Turso, and don't log the originals of errors that could quote them
- Throw a `PermanentError` (`src/errors.ts`) for anything that trying again soon won't fix, so that the scheduler doesn't retry it
- A run can pause on one model and resume on another. `withoutChatGptParts` removes what other providers can't read

#### Database (Drizzle ORM + Turso/LibSQL)
- Schema in `src/db/schema.ts`
- Client in `src/db/client.ts`
- Utility functions in `src/db/utils.ts`
- All tables have `id` (auto-increment int primary key) and `created` (date)

#### AI Tools Pattern
Define tools using `tool()` from `ai` SDK:
```ts
const toolName = tool({
  description: "Tool description",
  inputSchema: z.object({ ... }),
  execute: async ({ param1, param2 }) => {
    try {
      // Logic
      return result;
    } catch (error) {
      console.error("Error in toolName:", error);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
});
```

#### Scheduling
- `src/scheduler.ts` runs reminders, automations and the morning brief (`src/brief.ts`), all stored in `scheduledMessages`
- `scheduledFor` is always the next run and only moves on once a run is over, so anything missed is simply due on startup
- `manageCronJobs`, its approval rule and its description live in `src/automation_tool.ts`
- `runAutomation` in `src/main_bot.ts` is passed to `scheduler.start()`, because importing it would be circular
- An automation ends silently by calling the `nothingToReport` tool. So its reply must not be streamed: whether to send it is only known once the run is over
- Parse and format times with `src/time_utils.ts`. Timezone: `Europe/Vienna`

## Environment Variables
Required in `.env`:
- `BOT_TOKEN` - Telegram bot token
- `OWNER_CHAT_ID` - Owner's Telegram chat ID (string)
- `TURSO_DATABASE_URL` - Turso database URL
- `TURSO_AUTH_TOKEN` - Turso auth token
- `DEFAULT_MODEL` - Default AI model (e.g., `mistral-large-latest`, `provider/model` for OpenRouter, or `chatgpt:<model>`)

Optional:
- `BROWSER_EXECUTABLE` - Chromium to use instead of the one Playwright installs
- `PUBLIC_URL` - Public https address for sign-ins and private input
- `SECRETS_KEY` - Encrypts saved passwords and keys
- `CHATGPT_AUTH_FILE` - Where the ChatGPT sign-in is kept

Optional:
- `PUBLIC_URL` - Public https address that leads to port 3001, so that sign-ins to MCP servers finish by themselves

## Key Libraries
- **gramio**: Telegram bot framework
- **drizzle-orm**: TypeScript ORM for database operations
- **@ai-sdk/mistral** + **@openrouter/ai-sdk-provider** + **@ai-sdk/openai**: AI model providers
- **jose**: Verifies the ID token of a ChatGPT login
- **@e2b/code-interpreter**: Code execution in sandbox
- **playwright-core**: Browser automation
- **croner**: Job scheduling
- **@modelcontextprotocol/client**: MCP client with OAuth

## Patterns to Follow

### Database CRUD
Use `db_crud` tool pattern for operations:
```ts
// Create
await db.insert(tableName).values(data).returning();
// Read
await db.select().from(tableName);
// Update
await db.update(tableName).set(data).where(eq(tableName.id, id)).returning();
// Delete
await db.delete(tableName).where(eq(tableName.id, id)).returning();
```

### Telegram Message Sending
`sendTextToOwner(text)`, `sendText(chatId, text)` and `sendImage(chatId, url)` from `src/telegram.ts`. They throw if Telegram rejects a message. The text ones also split long text and wait out rate limits.

Text is sent exactly as written. Only the assistant's own replies to the owner go through `sendMarkdownToOwner(markdown)`, which falls back to plain text if Telegram rejects the formatting.

### In-Memory State
Use `Map` for tracking state: `const timers = new Map<number, Cron>()`
