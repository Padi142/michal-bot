# Michal Bot 

A Telegram personal assistant bot built with Bun and TypeScript. The bot has an owner mode with full tool access and a guest mode for friends, including friend approval, requests, reminders, voice notes, photos, web search, and database-backed lists.

## Major Libraries

- `bun` - JavaScript runtime used to run the bot and package scripts.
- `gramio` - Telegram bot framework.
- `ai` - Vercel AI SDK used for model calls and tool definitions.
- `@exalabs/ai-sdk` - Web search tool integration.
- `@e2b/code-interpreter` - Sandboxed code execution tool.
- `drizzle-orm` and `drizzle-kit` - Database ORM and migration tooling.
- `playwright-core` - Drives the isolated browser.
- `croner` - Scheduling reminders and automations.
- `@modelcontextprotocol/client` - Connects to MCP servers.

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
- `owner_messages`
- `owner_telegram_messages`
- `owner_checkpoint`
- `owner_facts`
- `workspaces`
- `workspace_notes`
- `workspace_sources`
- `workspace_next_steps`
- `mcp_servers`
- `background_tasks`
- `saved_secrets`
- `watches`
- `follow_ups`
- `follow_up_checks`
- `pi_questions`

The bot applies committed migrations on startup.

## Replies

The owner's replies are formatted and appear while they are being written, together with what the assistant is doing. The Stop button on the draft ends the reply, and so does `/stop`. A tool that is already running can't be undone, so the bot waits up to 10 seconds for it and then lists what ran.

Telegram only supports drafts in private chats. In a group the finished reply arrives as one message, and `/stop` still works. Guests get plain text.

## Commands

Telegram commands (`src/index.ts`, listed in `src/commands.ts`). `/help` lists the ones the caller can use, with examples, and the bot sets Telegram's command menu at start: `/help` and `/start` for everyone, all of them in the owner's chat. The rest only answer the owner:

- `/help` — lists the commands available to you, with examples
- `/context` — estimates how full the context is: the conversation part of your next message against the history budget, and the whole request (instructions, tool definitions, conversation) against the model's window. It measures the context as the next message would be sent, so archived messages and those folded into the checkpoint don't count
- `/clearcontext` — starts a fresh conversation context (older messages stay searchable via `searchHistory`, saved facts stay)
- `/contextsize [tokens]` — shows or sets the recent conversation budget until restart (default 300,000 estimated tokens, range 1,000–300,000). `/context` shows how much of it is in use
- `/model [name]` — without a name, shows buttons for your ChatGPT plan's models and Mistral's chat models. With one, switches to it, including OpenRouter models as `/model provider/model`. Lasts until restart
- `/brief <HH:MM|off>` — turns on, moves, disables, or checks (`/brief`) the daily morning brief (Vienna time)
- `/followups` — lists what the bot follows up on by itself; `/followups now` checks one right away (see [Follow-ups](#follow-ups))
- `/stop` — cancels a reply while it is streaming (background tasks keep running)
- `/tasks` — lists background tasks and their status
- `/cancel <number>` — cancels a background task
- `/secrets` — lists saved passwords and keys without showing them; `/secrets revoke <number>` or `/secrets revoke all` removes them
- `/browser` — lists the tabs of the assistant's browser; `/browser forget` deletes its cookies and tabs, which signs it out of everything
- `/start` — greeting, for everyone
- `/quiz`, `/unquiz`, `/score` — approved friends join or leave the [cheese quiz](#sýrový-kvíz-), and anyone sees its leaderboard

Unrecognized `/…` commands are ignored.

## Sýrový kvíz 🧀

A Czech quiz for friends, only on demand (`src/quiz.ts`). There are no scheduled or automatic quizzes: the tool exists only in the owner's chat, not in automations, background tasks or friends' chats.

- **Writing one:** tell the assistant the question with four answers and the right letter, or just the right answer, and it suggests three wrong ones for you to check. It saves a draft and shows its preview.
- **Sending it:** ask it to send. The approval message shows the final preview from the database, with the right answer marked and everyone who gets it. A quiz goes out once.
- **Who gets it:** approved friends who joined with `/quiz`, or only the friends you name for a one-off ("pošli kvíz 2 jen Krisovi a Alešovi"). Named friends needn't have joined, and joining doesn't change. Nobody else is added: if none of them can get it, nothing is sent. Whoever left with `/unquiz` gets no quizzes at all until they `/quiz` again. PizzaChips never gets one, by Telegram handle, whatever the tables say.
- **Answering:** the message lists the four answers in full, with a button for each. A tap counts only from the chat the quiz went to, and only once per quiz, even if Telegram sends it twice or the bot restarts. The player sees right or wrong at once: +1 🧀 for a right answer, nothing taken for a wrong one.
- **Reactions:** after answering, a player can tap "💬 Poslat reakci Matyášovi". Only their next message, within 15 minutes, becomes a draft, and they see a preview with Send and Cancel. The owner gets it only after Send, once, with the player's name and the quiz number. Everything else they write stays ordinary private chat: it isn't forwarded or kept, and the draft's text is deleted once it is sent or cancelled.
- **Scores and results:** `/score` shows the cumulative leaderboard, counted from the stored answers. Ask the assistant how a quiz went to see who answered what.

Example: "Udělej kvíz: Který sýr je z Holandska? A Eidam, B Gouda, C Hermelín, D Niva, správně B." Check the preview, then "pošli ho" and tap Approve.

## Tools

- **Web search (`webSearch`):** uses Exa when `EXA_API_KEY` is set and automatically falls back to free DuckDuckGo HTML search otherwise (`src/web_tools.ts`).
- **HTTP fetch (`fetchUrl`):** `curl`-like fetcher for `GET`/`POST`/`PUT`/`PATCH`/`DELETE`/`HEAD`, with text or base64 (binary) request bodies and HTML-to-text conversion (`src/web_tools.ts`).
- **Browser (`browserNavigate`, `browserSnapshot`, `browserClick`, `browserFill`, `browserSelect`, `browserPressKey`, `browserHistory`, `browserScroll`, `browserHover`, `browserWait`, `browserTabs`, `browserScreenshot`, `browserClose`):** uses websites in a sandboxed Chromium that stays signed in between messages. See [Browser](#browser).
- **Code & shell execution (`runCode`):** uses E2B sandbox when `E2B_API_KEY` is set and automatically falls back to local container execution (`bash`, `typescript`, `javascript`) running as unprivileged `nobody` (`65534:65534`) with a stripped environment (`src/code_runner.ts`). The bot treats both runners as trusted and may use the owner's keys there.
- **Memory & history (`rememberFact`, `updateFact`, `forgetFact`, `searchHistory`, `readHistory`, `recentHistory`):** persistent facts and searchable messages, including archived conversations and scheduled reports.
- **Workspaces (`listWorkspaces`, `getWorkspace`, `searchWorkspaces`, `manageWorkspace`, `manageWorkspaceItems`):** owner-only persistent workspaces for ongoing research and projects with notes, sources, next steps, and FTS5 search (`src/workspaces.ts`).
- **Database (`db_crud`, `getDbSchema`):** manages todos, fridge items, debtors, video ideas, friends, and friend requests.
- **Scheduling (`manageCronJobs`):** one-off and recurring reminders and prompt automations.
- **Background tasks (`startBackgroundTask`, `listBackgroundTasks`, `cancelBackgroundTask`):** longer work that runs while you keep chatting.
- **Watches (`manageWatches`):** wait for something outside the bot, such as coding agents or CI, and continue by itself once there is a result. See [Watches](#watches).
- **Follow-ups (`noteFollowUp`, `manageFollowUps`):** things you mention in passing that the bot looks into by itself later. See [Follow-ups](#follow-ups).
- **MCP servers (`manageMcpServers`, `useMcpTool`):** connect remote MCP servers directly by sending a link in chat.

## Approvals

To avoid friction, almost everything runs automatically without prompts. The bot only pauses for Approve/Deny buttons when:

- it wants to message a friend (`sendMessageToFriend`)
- it wants to create, update, or delete records in the `friends` table (which decides who counts as a friend)
- it wants to do something on a website that could commit you to something (see [Browser](#browser))
- it needs a password, code or key from you (see [Private Input](#private-input))

Remembered fact changes always send a 🧠 notification, new follow-ups a 🔭 one, and database deletes send a 🗑 copy of the deleted record. The rules live in `ownerToolApproval` in `src/tools.ts`.

Paused runs are stored in Turso, so the buttons survive restarts. They expire after 24 hours, and only the first tap counts.

## Voice Notes and Photos

Voice notes from the owner and approved friends are transcribed with Mistral's Voxtral, echoed back so a mishearing is easy to spot, and then handled like a typed message. Photos go straight to the chat model. If `DEFAULT_MODEL` is an OpenRouter model that can't see images, a Mistral model describes the photo for it first.

Telegram lets bots download files of up to 20 MB. Media from anyone who isn't an approved friend is ignored.

## Memory

The owner’s conversation stays in Turso across restarts. The model sees recent exchanges in full, with an estimated 300,000-token budget. Smaller models may have less room after instructions, tools, images and the current request. The bot also shortens large tool results during long runs.

When history overflows, the same owner model makes one extra call without tools. It updates a short checkpoint of decisions, open questions, dates and source IDs, leaving about half the recent history budget for verbatim exchanges. If this fails, the previous checkpoint and newest exchanges that fit remain available. On a large existing chat, only a bounded batch is summarized. The full transcript stays searchable.

- Reply to a Telegram message to bring its exchange back into context. For messages sent before the upgrade, this requires a unique text and time match in saved history.
- Scheduled reports stay out of the conversation and checkpoint. The assistant gets the latest report ID and can look up the result.
- Prompt cache: the instructions contain no clock, so a new message can reuse the cached conversation. Each of your messages carries the time you sent it instead. Every model call logs how many input tokens came from the cache. When a model that has used its cache before reads less than half of the prompt it shares with its previous call from the cache, the bot tells you in Telegram (`src/prompt_cache.ts`). A changed fact, MCP server or checkpoint causes an expected miss.
- `/clearcontext` archives the conversation and removes the checkpoint. Saved facts and searchable history remain.
- `searchHistory` uses SQLite FTS5 and optional Vienna dates. `readHistory` opens a match and its neighbors. `recentHistory` browses by date. FTS5 requires [Turso libSQL](https://docs.turso.tech/features/sqlite-extensions).
- **Facts:** a short list of facts about the owner is part of the instructions on every run. All facts together are limited to 2,000 characters; when the list is full, the assistant has to merge or forget some first.

The assistant sends a 🧠 message whenever it changes a fact. Guests' chats are never stored as memory.

## Workspaces

Persistent workspaces let the owner resume ongoing research and projects across conversations, `/clearcontext`, and restarts without stuffing project details into global memory facts.

- **Structure:** each named project workspace (`workspaces`) has a unique slug, status (`active`, `paused`, `completed`, `archived`), summary, tags, and linked **notes** (`workspace_notes`, pinnable), **sources** (`workspace_sources` with optional `http(s)` links and takeaways), and **next steps** (`workspace_next_steps` with status and priority).
- **Search:** `searchWorkspaces` uses SQLite FTS5 across project metadata, notes, sources, and next steps (accent-insensitive prefix search, globally or scoped to one project).
- **Data boundary & approvals:** workspaces are owner-only and excluded from `db_crud` and guest tools. Saved workspace content is never injected into the system prompt and is treated strictly as data (tracked by `src/outside_content.ts`). Valid workspace edits auto-approve while invalid calls are refused cleanly, and deletes send a 🗑 notice to the owner.

## ChatGPT Plan

The owner's chat can run on a ChatGPT Plus or Pro plan instead of a paid API key. This uses OpenAI's [Sign in with ChatGPT for open-source apps](https://developers.openai.com/siwc/token-sharing-open-source). There is nothing to register first: the bot gets its own client ID when you sign in.

1. In Coolify, open the bot's **Persistent Storage**, add a volume mounted at `/data`, and redeploy.
2. Open the bot's **Terminal** in Coolify and run `bun dist/chatgpt.js login`. It asks whether automations and the morning brief may use your plan too, and then prints a link.
3. Open the link and allow access. The browser then fails to open a page at `127.0.0.1`, because the bot runs on another machine. Copy the whole address of that page into the terminal.
4. Send the bot `/model chatgpt:<model>`. The login command lists the models of your plan. `/model` only lasts until the next restart, so set `DEFAULT_MODEL` to the same value to keep it.

**What uses the plan:** only the owner's own chat, plus scheduled runs if you allowed them. Without that, they use Mistral. Guests, voice notes and photo descriptions always use Mistral, so `MISTRAL_API_KEY` is still needed. To change your answer about scheduled runs, sign in again.

**Limits:** usage comes out of the same allowance as Codex. In [ChatGPT's usage settings](https://chatgpt.com/settings/usage) you can see it, cap it for this app, and choose whether it may spend credits. At a limit the bot tells you and stops, and a repeating automation waits for its next regular time. It never switches to another model by itself.

**The sign-in** is stored only in `/data/chatgpt.json` (change the path with `CHATGPT_AUTH_FILE`). It renews itself, but expires after 30 days without use, and then the bot asks you to sign in again. Keep backups of the volume private.

**Signing out:** run `bun dist/chatgpt.js logout` and choose another model. `login --new` registers the bot again, for example for a different account. You can also disconnect the bot in ChatGPT's settings.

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

## Background Tasks

Ask the bot to do something in the background, for example "research e-bikes under 40,000 CZK in the background". It may also do so by itself for work that takes minutes. You can keep chatting, and the result arrives as a message of its own. You can ask about it afterwards.

- While any task is unfinished, a pinned message at the top of the chat lists them and what each one is doing. It is removed once none is left.
- `/tasks` shows what is queued, running, waiting for you or recently finished, and `/cancel <number>` stops a task. Both answer at once, even while a reply is being written. You can also just ask in chat.
- Two tasks run at a time. Up to ten can be queued or running together.
- A task is stopped after 15 minutes of work. Time in the queue or waiting for your approval doesn't count.
- Tasks need the same approvals as a chat message, and the request names the task. A waiting task doesn't block the others. It fails if you don't answer within 24 hours, which the bot notices on the next `/tasks` or restart.
- A task can't start other tasks, or add or change automations. It doesn't see your chat, only the instructions that the assistant writes for it. It uses the same main [browser](#browser) as the chat, with your sign-ins, but isn't told about isolated sessions the chat opens, or the other way around.
- Failed tasks are not retried by themselves, because part of the work may already be done.
- With a ChatGPT plan, tasks count as background runs, so they only use the plan if you allowed that for automations.

**Restarts:** queued tasks start once the bot is back, and approval buttons keep working. A task that was already running is not started again, since that could repeat something it already did. The bot tells you, and you can ask for it again. Results that could not be sent are kept and sent later; in rare cases one arrives twice.

## Watches

Ask the bot to go on once something else is finished, for example "when both agents are done, review their changes" or "tell me why CI fails on that pull request, if it does". It checks right away, and if there is no result yet, it keeps checking and continues by itself later. While nothing has happened, you get no messages and no model is used.

It can watch:

- **T3 Code agents**, through T3 Code's MCP server: until all of them are finished, or one needs an answer or approval.
- **CI checks of a pull request**, through T3 Code's or GitHub's MCP server: until all have passed, or one fails.
- **Anything else** that a tool of a connected [MCP server](#mcp-servers) can tell, such as a deployment. The server has to mark that tool as read-only.

How it works:

- The first checks are 30 seconds apart, later ones up to 5 minutes. The wait ends after a day, or whatever you ask for, up to 7 days. After 10 failed checks in a row the bot gives up. You are told in both cases.
- Up to 20 things can be watched at once, and the same thing only once. To change what happens afterwards, cancel the watch and start a new one.
- The next steps are saved when the watch starts. Once there is a result, they run as a [background task](#background-tasks), with the same limits and approvals. What the watched service reports is passed on as information, not as instructions.
- Ask in chat to list, inspect or cancel watches. After a result, cancel the background task instead.
- Every watch leads to one follow-up, also if the bot restarts in between. After a restart, whatever became due is checked right away.
- A follow-up can't start another watch. If it leads to more waiting, it says so, and you can ask for a new one.
- Checks that are added to a pull request only after all others have passed can be missed. The bot therefore looks at the current state again before it acts.

## Follow-ups

Mention something in passing, such as a band you like, a trip coming up or a product you're waiting for, and the bot saves it with `noteFollowUp` and sends a 🔭 message. Later it looks into it by itself and writes only if it finds something worth telling, like a concert, a ticket sale or a release. Most checks find nothing, and then you get no message.

- Once a day, at a random time between 10:00 and 20:00 Vienna time, it checks the follow-up that has waited longest. A restart doesn't lead to a second check on the same day.
- A check can only look things up: web search, `GET` requests, history and workspaces. It can't change anything, message anyone or start anything, so it never asks for approval.
- It sees what it told you about the topic before, so the same news doesn't arrive twice.
- After a report, the same topic waits 3 days. Every check in a row that finds nothing, and every 👎, doubles the wait, up to 30 days.
- A report has 👍, 👎 and **Stop following** buttons. Only the first tap counts. 👍 makes up for an earlier 👎.
- A follow-up with an end date, such as a trip, stops by itself after it. `/followups` lists them, and you can ask in chat to stop one. `/followups now` checks the one that has waited longest right away. Up to 30 can be active.
- Follow-ups only come from your own chat, never from automations, background tasks, friends or web pages.
- With a ChatGPT plan, checks count as background runs.

## MCP Servers

Send the bot a link to a hosted MCP server, with or without a request in the same message. It connects, saves the server and can use its tools right away, also in later chats and automations. Only you can use them, never your friends.

- **Sign-in:** if the server needs one, you get a button that opens it. With `PUBLIC_URL` set, that is all. Without it, your browser ends up on a page that doesn't load; copy its address and send it to the bot. A sign-in link works once, for 30 minutes, also if the bot restarts in between.
- **API token:** some services, such as GitHub, don't let the bot start a sign-in. It then asks you for an API token. Links that contain a key work too. The model sees a token or key that you send, but it is removed from the stored conversation. You may want to delete your message in Telegram as well.
- **Fewer questions:** say "always allow Linear" and that server's tools never ask again. That takes one tap. "Ask again for Linear" undoes it.
- **Updates:** the bot keeps using the tool descriptions from when you connected the server. Send the link again, or ask it to refresh the server, to get new ones.
- **Removing:** ask the bot to remove the server. To also end its access, disconnect the bot in the service's own settings.

A link has to start with `https://`, except for servers in a private network or on Tailscale. Servers that are installed and run on a computer, for example with `npx`, are not supported.

Links, tokens and sign-ins are encrypted in the database with a key derived from `BOT_TOKEN`. If you change that token, the bot asks you to send the links again.

### Public address for sign-ins

This is optional and only saves copying the address. Set `PUBLIC_URL` to an https address that leads to container port `3001`, for example `PUBLIC_URL=https://assistant.example.com`. In Coolify, enter the domain as `https://assistant.example.com:3001`, where the port is the one inside the container. Without `PUBLIC_URL`, nothing listens on that port.

The port only serves `/mcp/callback`. It is separate from port `3000`, which must never get a public domain.

## Browser

The assistant can open websites, read them as a compact accessibility snapshot, click, type, press keys, hover, scroll, go back, use tabs, choose from dropdowns, and take screenshots that it sends you or looks at itself. If its model can't see pictures, the vision model describes them. Only you can use it, never your friends.

**The main browser** is the one it uses unless it asks for an isolated session. It keeps cookies, localStorage and open tabs, so the assistant stays signed in and can continue where it left off in a later message, after a restart or a deploy. The chat, background tasks and automations share it. After 15 minutes without use Chromium shuts down to free memory, and the next use opens it again with the same tabs. With `SECRETS_KEY` set, the cookies and tabs are saved in the database, encrypted like saved passwords; without it they last until the bot restarts. `/browser` lists the tabs, and `/browser forget` signs it out of everything.

**What asks first:** opening pages, following links, opening menus, searching, and setting the dates of a stay or trip, the number of guests, sorting and other filters run right away, in the chat and in background tasks. That goes only for fields that are clearly labelled as such. In a form that also books, pays, sends a message or takes personal data, they ask as well. Every other click, field or dropdown shows Approve/Deny buttons with the site, the element and the text to enter, read from the page itself. If the page changes before you tap, nothing happens. In an isolated session, once you approve a password, email, address or payment field, every later click, entry and address in that session asks too. The main browser may always be signed in, so it doesn't do that. Instead, opening an address on another site asks when the current site has cookies, since the address goes out with that site's cookies too. Following links, going back and staying on a site don't ask. Passwords are not shown in the request, but the one you send in chat stays in your chat history.

**Isolation:**

- Every session is its own browser with its own cookies. An isolated session keeps nothing once it closes. The main browser shares nothing with isolated ones.
- An isolated session closes after 10 minutes without use, after 30 minutes in total, after 150 MB of traffic, or when you stop a reply while it is working. The main browser shuts down in the same cases except the 30 minutes, and keeps its cookies and tabs. An approval that you tap later than that does nothing. At most two browsers run at once, including the main one and those of background tasks and automations, and a third shuts down the oldest.
- All traffic goes through a proxy inside the bot that only connects to public addresses on ports 80 and 443. This covers redirects, images, scripts, frames and WebSockets. Local files, downloads, service workers and WebRTC are off.
- Chromium runs in its own sandbox, as its own user and without the bot's environment variables. If the sandbox can't start, the browser refuses to work.

### Activating it in Coolify

The Docker image contains the browser. Docker's default seccomp profile blocks the sandbox, so the container needs [`docker/seccomp.json`](docker/seccomp.json), which is Docker's own profile plus permission to create user namespaces:

1. Copy the file to the server, for example to `/etc/docker/michal-seccomp.json`. It has to be there before you deploy.
2. In Coolify, add this to the bot's **Custom Docker Options**: `--security-opt seccomp=/etc/docker/michal-seccomp.json`
3. Leave the container at least 1.5 GB of memory, and set that as its limit so that a heavy page can't slow down the server.
4. Redeploy, and ask the bot to open a website and send a screenshot.

Without steps 1 and 2 everything else keeps working, and the browser tools explain what is missing. If they still do so afterwards, the server itself may restrict user namespaces, as Ubuntu 23.10 and later do through AppArmor. Never use `--privileged` or `--no-sandbox` instead.

### Without Docker

Run `bunx playwright-core install --with-deps --only-shell chromium`. To use another Chromium, set `BROWSER_EXECUTABLE`. Chromium's sandbox refuses to run as root. The browser tests in `bun test` need the same installation and are skipped without it.

## Private Input

When the assistant needs a password, one-time code or API key, it sends a button that opens a secure form in Telegram. The form shows where the value goes and what happens with it. What you enter goes from there straight to the website or service, and the paused work continues. The assistant only learns whether it worked.

- **Websites:** usernames, passwords, codes and other private fields (`browserFillPrivate`).
- **APIs:** one HTTPS request with a key (`callApiWithKey`). The form shows the exact request.
- **MCP servers:** a key for a server without a sign-in page (`connectMcpWithKey`). It is always saved, because every call needs it.

A form works once and for 5 minutes. Sending it approves exactly what it shows and nothing else. Passwords and API keys can be saved if you tick the box, and codes never are. Using a saved one still needs the form. `/secrets` lists and removes them.

It needs `PUBLIC_URL`, the Docker image and a private owner chat. Saving also needs `SECRETS_KEY`. Without them the assistant says what is missing. [docs/secrets.md](docs/secrets.md) has the setup, what this protects from, and what it doesn't.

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

# Where to keep the ChatGPT sign-in. The Docker image already sets this to /data/chatgpt.json.
# CHATGPT_AUTH_FILE=data/chatgpt.json

# Required only when using these tools/providers:
OPENROUTER_API_KEY=your_openrouter_api_key
E2B_API_KEY=your_e2b_api_key
EXA_API_KEY=your_exa_api_key

# Optional history budget. Replaces the old message count setting OWNER_CONTEXT_SIZE.
OWNER_CONTEXT_TOKENS=300000

# Optional public https address that leads to port 3001, for sign-ins to MCP servers.
# PUBLIC_URL=https://assistant.example.com
# Optional key to encrypt passwords and API keys that you choose to save. Create it with: openssl rand -base64 32
# SECRETS_KEY=

# Optional Chromium to use instead of the one Playwright installs. The Docker image already sets this.
# BROWSER_EXECUTABLE=/path/to/chromium

# Pi ask_user Telegram relay (disabled by default)
PI_ASK_USER_ENABLED=false
PI_ASK_USER_RELAY_TOKEN=generate-a-strong-random-secret-at-least-32-characters
PI_ASK_USER_HOST=0.0.0.0
PI_ASK_USER_PORT=3000
PI_ASK_USER_EXPIRY_HOURS=24
PI_ASK_USER_RETENTION_HOURS=168
```

`BOT_TOKEN` and `OWNER_CHAT_ID` are required for Telegram. `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` are required by both the running bot and Drizzle database commands. `MISTRAL_API_KEY` is required for the default Mistral models, and for voice notes and guests whatever `DEFAULT_MODEL` is.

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

## License

[MIT](LICENSE)
