# Context management for Michal

**Recommendation.** Keep one continuous owner conversation. Give the model recent exchanges in full, a short record of unfinished work, and a way to open the original exchange when precision matters. Keep the existing Turso database and full-text index.

Suppose you compare three trains, settle on the second, then change the budget to €80. Overnight, several automations report back. In the morning, “does the second one still fit?” should refer to the train and the corrected budget. A Telegram reply to a particular report should instead bring that report into focus.

## What other agents do

| Source | Useful pattern |
| --- | --- |
| [OpenClaw sessions](https://docs.openclaw.ai/concepts/session), [compaction](https://docs.openclaw.ai/concepts/compaction) and [scheduled jobs](https://docs.openclaw.ai/automation/cron-jobs/payloads#execution-styles) | A continuous session can keep recent turns plus a checkpoint covering pending requests, decisions and uncertainties. Jobs can run separately. Only human messages reset the idle clock. |
| [Hermes memory](https://hermesagent.com/docs/user-guide/features/memory) and [session search](https://hermesagent.com/docs/user-guide/sessions#session-search-tool) | Keep a small profile and use SQLite FTS5 to locate past messages. Fetch surrounding messages by ID to see how a discussion ended. |
| [Letta conversations](https://docs.letta.com/concepts/conversations) | Threads compact independently while sharing an agent’s long-term memory. |
| [Mastra observational memory](https://mastra.ai/docs/memory/observational-memory) | Background models progressively convert old messages into dated notes and consolidate them. This offers continuity at the cost of more model calls and coordination. |
| [OpenAI session memory](https://developers.openai.com/cookbook/examples/agents_sdk/session_memory) and [Google ADK compaction](https://adk.dev/context/compaction/) | Trim at turn boundaries, keep the source transcript, and use token volume to handle unpredictable message sizes. |

## What to build first

1. **Separate chat from notifications.** [Scheduled runs](../src/main_bot.ts) already start separately, but each report writes a synthetic user message and an assistant reply into the chat. Tag their origin. Keep reports searchable and make the latest delivered report available by reference for “what was that about?” Exclude them from the ordinary chat budget and summary. Approval decisions stay with the run that requested them.
2. **Use Telegram’s reply target.** The [message handler](../src/index.ts) already passes the reply ID to the Pi relay. Do the same for owner chat. Map incoming and outgoing Telegram IDs, including split replies, to their stored turn. When the owner replies, include the referenced exchange once, even across a clear. Restrict lookups to the owner’s chat and known owner/bot messages. [Telegram can omit the original](https://core.telegram.org/bots/api#message), so ask if the reference is missing or ambiguous.
3. **Budget complete turns.** Replace the [12-row cutoff](../src/history.ts) with a starting ceiling of 300,000 estimated tokens for chat history. Reduce it to fit the selected model after allowing for instructions, tool schemas, media, the new request, tool results and output. Always prioritize the new request and explicit reply. Never silently truncate an oversized request. Recheck during long tool loops with the [AI SDK’s prepareStep](https://ai-sdk.dev/docs/agents/loop-control#context-management). Preserve tool-call/result pairs, pending approvals and outside-content flags.
4. **Make search expandable.** Return message IDs, dates and short excerpts. Let the model fetch a few neighboring turns around a hit, with optional Vienna date filters. Exclude only the IDs actually in this request. The existing search assumes the latest N rows are visible, which is already wrong for isolated automations.

These changes need no extra model calls for ordinary messages. Keep the existing 2,000-character facts budget. Store actual reminders and permissions in their existing tables.

## When the conversation exceeds the budget

Test a single checkpoint against the simpler version above. At 300,000 tokens, keep about 150,000 recent tokens verbatim and summarize the older completed turns into at most 600 tokens. These are starting values to tune. Record the current goal, latest constraints, numbered choices, decisions, outstanding questions and source message IDs. Drop superseded or completed items. Preserve dates so an old plan cannot silently become today’s task.

Update the checkpoint only on overflow, using the previous version and newly displaced turns. Run without tools during the owner’s request. Save the covered message range and checkpoint together. If summarization fails, retain the previous checkpoint and continue with the newest turns that fit. The full transcript stays available. [Anthropic describes the detail-loss risk](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents).

Treat summaries and recalled text as historical evidence. Preserve [outside-content provenance](../src/outside_content.ts), keep them out of trusted instructions, and never infer authorization or write permanent facts from a summary. Recheck live records before acting. A paused approval must resume from its own snapshot.

## Controls and retention

- `/context` shows the current budget, the loaded turns, whether a checkpoint is in use, and what the whole request takes of the model's window (built in `measureOwnerContext` in `src/main_bot.ts`). Keep `/clearcontext` as a fresh start that drops the checkpoint and archives messages. Older material remains available by explicit reply or search.
- Keep retention independent of prompt size. Preserve existing history by default. A future delete operation should remove affected rows and derived summaries, invalidate affected pending snapshots and rely on the existing FTS delete trigger. Redaction should also invalidate derived text.
- Expire [approval snapshots](../src/approvals.ts) automatically after 24 hours. Today an untouched request can retain its photo and tool data indefinitely because expiry is checked only on a button tap.

## How to decide whether it works

Replay the same conversations against today’s code, the first four changes, and the checkpoint variant. Include a revised budget, an old Telegram reply, overnight notifications, a long paste, a cleared chat and an unanswered question. Check that the right source is found, the latest correction wins, and the assistant admits missing information. Track total tokens including summaries, extra calls and time to first reply. These cases draw on [LongMemEval](https://arxiv.org/abs/2410.10813). Consider semantic retrieval only if paraphrased requests repeatedly miss known history.
