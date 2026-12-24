# Hath

Agent runtime for dadi. It owns agent identity, the threads, each agent's loop and its rolling transcript, reminders, inter-agent messaging, and the audit log. Every model call goes to Dwar. Hath never talks to a provider. Unauthenticated; private mesh only.

## Dependencies

- Postgres (`DATABASE_URL`)
- Dwar at `http://dwar.dadi` for chat (agent steps on `/chat/complete/stream` with a block-list `system`, so a Dwar that accepts one, with its chat effort at `xhigh`, runs before this Hath; user turns and tool results may carry image blocks, which Dwar validates and shrinks, so Hath sends the original bytes)
- Yaad at `http://yaad.dadi` for memory tools
- Ghar at `http://ghar.dadi` for home device tools
- Nas at `http://nas.dadi` for helper tasks (browsers and terminals), the host filesystem, and its event stream (also mesh DNS / logging)

## Layout

```
hath/
  src/
    app.ts, config.ts, logging.ts, errors.ts, constants.ts, agent-icon.ts (the icon catalogue), timeline.ts (the thread's history: unit keys, cursors and work blocks; its reads are `db/timeline.ts`)
    db/           Drizzle, migrate, messages, agent logs
    dwar/         Dwar axios client
    yaad/         Yaad axios client
    ghar/         Ghar axios client
    nas/          Nas axios client (helper tasks + event stream, filesystem, terminals)
    push/         APNs: the provider client (`apns.ts`) and the notifier that sends notifications and clears them (`notifier.ts`)
    runtime/      the engine (`engine.ts`), one agent's loop (`loop.ts`, `step.ts`, `interrupts.ts`), the rolling transcript (`window.ts`), what an agent reads (`context.ts`), runs (`recovery.ts`, `pending.ts`, `stop.ts`), the thread's live signal (`work-feed.ts`), the clock (`scheduler.ts`, `watches.ts`, `reminders.ts`), messaging (`deliver.ts`, `send.ts`), `tool-set.ts` (the tools an agent and the router hold), transcript cache, Inbox uploads (`inbox.ts`), `box://` links (`box-link.ts`), events, locks
    tools/        every tool defined by a zod schema and a handler, in one registry (a code file)
    routers/      HTTP routes + schemas
    types/        domain types
  test/
  drizzle/
  prompts/
  config.toml
```

## Config vs env

`config.toml` (checked in): router queue timeout, tool-failure debounce, the recovery window, the prompt limit, margin and trim of the rolling transcript, the wait backoff, Dwar/Yaad/Ghar/Nas timeout and retry, and `[files]`: `dir`, the box folder Hath keeps files in, and `cache_retention_days`, how long the sweep keeps a cache file (see Files on the box).

Topology is hardcoded in `src/constants.ts`.

## Notifications and push

One rule says what notifies (`runtime/notifications.ts`), four things: a message an agent wrote to Ankur, an agent's work failing, something he said that could not be routed, and a timed plan he has not declined starting in ten minutes (`runtime/plan-alerts.ts` asks Yaad once a minute). Hath's reports and reminder firings go to agents and never notify. Hath emits a `notification` event on `GET /events` (`kind`, `id`, plain-text `text`, and the ids it is about) for any client to deliver. `GET /notifications/:id` reads back a recent one that is not a message.

The iPhone app registers its APNs token with `POST /push/devices` (`{token, environment: sandbox|production, name}`) and removes it with `DELETE /push/devices/:token`. Each notification becomes an alert push to every registered phone carrying ids but no text (agent id and seq for a message, the notification id and kind otherwise); the app's notification service extension fetches the words from the box over the mesh, so the words do not pass through Apple. Reading a thread sends a silent push that clears it. A token APNs reports dead is deleted; other failures are logged with APNs' reason (`push_refused`, `push_failed`).

Push is off until `APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_KEY_FILE` (the `.p8` path) are all set; none set logs "push notifications off", some set fails startup. The APNs topic and retry settings are `[push]` in `config.toml`. The appliance must mount the key and pass the three variables before push turns on; existing installs keep working without them.

`DATABASE_URL` is required at startup (no empty default). Nas injects it in compose and on the appliance (`postgres://hath:hath@hath-postgres:5432/hath`). There is no Hath `.env` — Postgres is not Preferences-editable; `.env.example` documents the variables. `TZ` is required too and must be an IANA zone: it is the box's time zone, which Nas writes to `/var/lib/dadi/timezone.env` from `/etc/localtime` on every boot and the container loads with `EnvironmentFile=`; compose requires it in the shell.

## Local run

```sh
cd ../nas
docker compose up hath hath-postgres
docker compose run --rm hath npm run db:migrate
docker compose run --rm hath npm test
```

Migrations run schema SQL. The tool registry is a code file, so there is nothing to sync and nothing to grant. The router is `POST /router`, not an agents row.

## CI / CD

| Workflow | When | What |
| --- | --- | --- |
| `ci.yml` → `ci` | PR + push to `main` | Postgres service, migrate, `npm test`, build images |
| `ci.yml` → `publish` | `main` after `ci` | Push `ghcr.io/<owner>/hath:{latest,sha}` |

**Deploying to the box.** Hath floats on `ghcr.io/dadi-os/hath:latest` with `AutoUpdate=registry` (see the Nas README, "How a module deploys"): a green `publish` is the release, and the box takes it at the 02:00 `podman-auto-update` run or at once through Nas `POST /pull_updates` with scope `modules`. There are no drop-ins and no sha to bump. A restart interrupts the agents' running turns, so call `/pull_updates` when no reminder is due within 10 minutes. Migrations run in `hath-migrate` before Hath starts and must be additive (add columns, tables and indexes; drop or rename only in a later release), because a unit that fails to start is rolled back to the previous image, which then runs on the migrated data. To roll back by hand, pull the previous `ghcr.io/dadi-os/hath:<sha>` and set it with a temporary `/etc/containers/systemd/hath.container.d/10-pin.conf` (and `hath-migrate`), `daemon-reload` and restart both units; delete the drop-in afterwards so Hath floats again.

## Logging / error codes

Logs follow the nas JSON contract (`service=hath`, request summary, `code` on errors). Default Fastify access logging is off.

HTTP errors: `{ "error": { "type": "<code>", "message": "..." } }`. Shared codes include `invalid_request`, `not_found`, `upstream_unreachable`, `internal_error`. Domain codes include `dwar`, `yaad`, `ghar`, `nas`, `conflict`, `stale_ref`, `retired`. See nas README for the shared catalog (`busy`, `forbidden`, `binary_file`, …).

## Agents

Every `agents` row is an agent. The router is not a row — it is `POST /router`. Agent primary keys are immutable lowercase kebab-case ids (`browser-manager`); there is no separate name column. API responses still expose `name` as an alias of `id` for desktop/roster compat. Every agent has an `icon`, a key of the fixed catalogue in `src/agent-icon.ts` (`GET /icons`), chosen by an agent and never by Ankur: its creator passes it to `spawn_agent` (required; a key outside the catalogue is a tool error naming every valid key), and the agent or its parent changes it with `modify_agent_prompt`. Clients map every key to their own glyphs. `icon` is null only on agents made before icons (see Agent icons below). Root agents have `parent_agent_id` null: they are the router's children. Nested workers point at a real parent. `GET /agents` includes ephemeral `running` (whether the agent has work in progress, and what it waits on) and `sessions` (Nas browsers and terminals the agent recently drove). Spawn/list do not attach; worker tools that take `browser_id` or `terminal_id` do. Both maps die with the process.

### Presence

Every agent record also carries `presence` (`src/runtime/presence.ts`), what the agent is doing, derived by Hath with no model call so Thaali and Khisso stop deriving it themselves: `{ state, activity, waiting_on, since }`.

- `state` ranks as both clients' agent sheets do: `working` (it has work in progress), `waiting` (it has a watch), `idle`. `since` is when its work began, the watch's start, or null when idle.
- `activity` is one sentence, or null. A working agent shows `Thinking` while its model call is out, else the sentence `TOOL_ACTIVITY` renders from the running tool's own arguments (`Reading piazza.com` for a `web_fetch`, `Reading syllabus.pdf`, `Searching memory`, `Steering a browser helper`; each value one line, at most 60 characters). The step in flight is held in memory (`PresenceTracker`). A waiting agent shows what it waits on (`Waiting on a browser helper (piazza.com) and finance-specialist`). An idle agent shows null.
- `waiting_on` lists the watch's targets: `{kind: "agent", agent_id}`, or `{kind: "helper", task, helper, status, host}` with the status and the host of the page in front (`active_url`) as Nas's `GET /tasks` has them now (null when Nas no longer lists the task).

SSE `agent_presence {agent_id, presence, at}` sends a changed presence: Hath recomputes it when the agent's work starts and ends, after `agent_spawned`, `agent_modified`, a `message` to or from the agent, each step and tool start, and `sessions_changed` for the agents it last saw waiting. Recomputes are coalesced to one per agent per second (`src/runtime/presence-feed.ts`), and the event is sent only when the presence differs from the last one sent. `GET /agents` is the source of truth.

## Router

`POST /router` is Dadi's translator: Ankur says what he wants, and the router picks the owner, writes the message he would send, and sends it as him; his app opens that thread when the agent answers. It is not an agent and not a conversation. The router is the null identity — the same as the user — so every message it sends lands in an agent's thread as `from_agent_id` null, written as Ankur. The router is ephemeral: it has no transcript and carries nothing between requests. Each request:

1. Stores the utterance as a `messages` row of kind `utterance` (from and to null), which belongs to no conversation: it is never in a thread or a transcript.
2. Runs the router: the same step machinery as an agent, calling Dwar `POST /chat/complete` (context-free on Dwar's side). System is `prompts/system.md` + `prompts/router.md` + identity + the active root agents; messages are exactly one turn, this utterance (headed `[From: Ankur]`) — no earlier request, nothing sent as Ankur, no reply to him, and nothing that arrives meanwhile. What is underway it finds with its tools. Nothing in code caps the loop; it ends when the model calls `yield`.
3. Returns `201 { messages: [{ to_agent_id, content, seq, created_at }] }` — every message it sent, in order (may be empty).

Router tools (declared in `src/runtime/tool-set.ts`): `send_message` (deliver as Ankur, with any file as its link in the content; a retired recipient is a `retired` error), `read_file`, `list_agents`, `recall_memory`, `spawn_agent` (creates a root), and `get_agent`, `get_logs` and `get_messages` on any agent. It cannot modify agents: agents reshape themselves. Its model turns and tool results log to `agent_logs` with a null `agent_id`: that is what marks the router's rows. The router's `get_logs` must name an agent; nobody reads the null identity's rows through a tool: they hold the router's turns. It routes one utterance at a time: a `POST /router` while one is being routed is refused with `409` and `{error: {type: "router_busy", message}}`, and the client keeps its draft.

SSE: `router_started`, then `router_finished` or `router_failed` (with `message`); since one utterance is routed at a time, a client shows routing from the start event to the next router event, and `GET /router` (`{routing}`) tells a device that connects meanwhile. After a route, each thread's `message` and `work_changed` events take over.

## The user is null

No user table. Human messages use `from_agent_id = null` / `to_agent_id = null`; the router shares that identity.

## The agent loop

Every agent is one loop. It holds every tool in the registry plus `send_message`, `list_agents`, `recall_memory`, `ingest_memory`, `manage_agent`, `modify_agent_prompt` and `yield` (`src/runtime/tool-set.ts`). A pass (`src/runtime/loop.ts`) is a series of steps: fold in what arrived, make one Dwar `POST /chat/complete/stream` call with `tool_choice: "auto"` at Dwar's configured effort, `xhigh` (the model can think and write before, alongside or instead of a tool call), run the tools it asked for, record the turn whole. There is no step limit. Passes are serialized per agent by a lock (`src/runtime/locks.ts`); a pass queued behind one that already read everything ends without a model call. An agent is **working** from the arrival that finds it idle until its last queued pass finishes (`enqueue` in `src/runtime/engine.ts`); that is in-memory state, not a record.

**Streamed steps and thoughts.** An agent's model call streams (`src/dwar/client.ts`): the step's result is the stream's final `message`, the same body the plain `/chat/complete` returns, so the loop and the stored `response` row are as they were. A stream that ends without its `message` (a drop, an `error` event) is a failed call under the plain call's retry policy (no answer, a drop or a status of 500 and up is retried, `[dwar]` attempts and backoff; anything else is `502 dwar`); nothing a failed attempt streamed is logged or kept, and there is no fallback to the plain route, so Hath needs a Dwar with the stream routes. A preempt or stop aborts the stream. While a call streams, its summarized thinking goes out as SSE `agent_thought {agent_id, step, text, thinking, seq, reset?, at}` (`ThoughtFeed`, `src/runtime/presence-feed.ts`): `step` numbers the agent's model calls from 1 and never repeats for an agent while Hath runs (a restart drops the stream, and the count with it); `thinking` is the step's whole thinking so far (its newest 32 KB), `text` its tail on one line (at most 280 characters, a leading `…` when cut at a word), and `seq` 1, 2, 3 … per step, so a client replaces what it holds with a newer `seq`; the first event after a retried call carries `reset: true` and `seq` 1. At most one per agent every 250 ms, leading and trailing; a call that ends drops its pending thought, so none comes after the step. Only the call in flight is held (one buffer per agent, freed when the call ends), and `GET /agents/:id/thread` returns it as `in_flight` on the block the agent works in, so a client opening mid-thought shows all of it. It is the same summarized thinking the thread's turn entry returns as `thinking` once the step is written; Hath logs none of it and makes no extra model call. The router keeps the plain `/chat/complete`.

**Concurrency inside the loop.** Messages that arrive between steps join the transcript before the next step, one user turn each, labelled as they always are. A message from Ankur also cancels the model call in flight (`Interrupts.preempt`, called from `deliver.ts`): the aborted call is logged with `aborted: true`, and the step runs again with his message in view. An agent's message, a reminder or a hath report cancels nothing. `stop_task({id})` halts one helper task; a later steer revives it.

**Stop.** `POST /agents/:id/stop` (Ankur's apps: right-click or long-press on an agent row or tile) stops the agent, not a piece of work (`src/runtime/stop.ts`): it cancels the call in flight, lets no further tool call run, drops the passes queued for it (its work ends when the current one does), halts every helper task the agent steered that Nas still lists as working (`helper_steers.agent_id`), drops its watch and records a `stop` activity row. Reminders are untouched, and the next arrival starts new work. It returns `{ stopped_tasks: string[], halt_failed: { task: string, error: string }[] }`: `stopped_tasks` the `task/<kind>/<id>` addresses halted, `halt_failed` those Nas refused, with its message.

**Ending a pass.** A turn ends the pass when it calls `yield`, or consists only of `send_message`, `steer_browser`, `steer_terminal` and saves (`ingest_memory`, `write_file`, `edit_file`, `set_reminder`, `cancel_reminder`, `stop_task`) with at least one of the first three, none failed; a store alone does not end it, so the agent reads what it returned. A pass that ends with asks or helper tasks pending records a watch on them (`runtime.wait_backoff_minutes`: 30 minutes, then 2 h, then 6 h as each wait times out with nothing new; after the last no watch is armed, and anything new that reaches the agent resets the count). A turn of text and no tool call reaches no one: a `[continue]` turn follows it (one that says the turn ran out of output room while thinking, when it did, however often that happens), and both go at the first rewrite after the work settles.

**One send path.** `send_message({to, content})` (`src/runtime/send.ts`): delivered when the call returns and never refused for what it says. `to` is `"ankur"` or an agent id; a message to oneself or a retired agent is an error, as is any other field. An agent message over 4,000 characters is rejected (`message_too_long`): the sender saves the detail as a file in the folder it is about and sends a short message with its link. A message has no status: whoever is asked answers with a message of their own.

**Clock facts hath sends.** A watch on the agent's pending items (asks no one answered and helper tasks still working, `src/runtime/pending.ts`) is recorded when a pass ends with any. The awaited reply or report wakes the agent by itself; when it falls due the tick wakes it with the facts and the check-in number (`wait_timeout` and `wait_armed` log the count and next delay). Reminders are separate and stay.

**The rolling transcript.** An agent's request is: the tools, then the system as two `cache`-marked blocks: the shared block (`prompts/system.md`, `prompts/agent.md`, then the directory of every active agent, the same for every agent, so the tools and this block are one one-hour cached prefix for all agents) and the agent's own ("You are `<id>`." and its charter), then the newest slice of its one transcript (`src/runtime/window.ts`, `ContextWindow`). The transcript is every message that reached the agent (`[From: Ankur · <iso time>]`, `[From: <agent id> · …]`, `[Reminder "<title>" · …]`, `[Helper · …]`, `[Tool result · …]`, `[Watch · …]`, `[Failure · …]`, one user turn each) and every step it took (a model turn with its tool results, never split), oldest first, across all its work; nothing restarts it. It lives in memory per agent and is loaded from `messages` (to the agent) and `agent_logs` (paged back until it fills the prompt) at boot or first use, and again when its cache has gone cold with no work in progress and older entries exist, so a rewrite refills what trims and compactions shed. There is no header, job ledger or activity block.

Dwar marks the newest message with Anthropic's five-minute cache entry, so a call reads from cache everything the agent's previous call sent, as long as nothing already sent changed; Hath places no other mark in the transcript, except on a call that adds more than 15 content blocks after the previous call's last message (a step of many parallel tool calls, a burst of arrivals): Anthropic looks back only 20 blocks from a mark, so that message is marked as well (`cache_breakpoint`, which Dwar keeps as a one-hour entry; already cached, it is read, not written) and the log's `window.lookbackMarked` is true. The mark is placed only when a call that completed (was measured) cached that prefix within the last five minutes; images past 24 MB of base64 between rewrites clear as at a rewrite, under Anthropic's 32 MB request limit. Between **rewrites** the prompt therefore only grows: steps replay whole, thinking included, and a step that was the newest of a call keeps the `[Now: …]` line that closed its results then. When the work ends it **settles**, which changes no byte. A rewrite is a call that writes the whole transcript to the cache anyway: the cache has gone cold (no call of the agent in the last 5 minutes in this process), the next call would pass the ceiling below, or the agent's own system part (charter, doctrine or tools) changed. A rewrite **compacts** settled steps, the one time older entries change: thinking and Now lines go, a text-only turn goes with its `[continue]`, and a result longer than its tool keeps once settled (`settledResultChars` on the tool's definition, or for `list_agents` and `recall_memory` the table in `tool-set.ts`, else `SETTLED_RESULT_MAX_CHARS`, 24,000; the listings, `find_files` and `read_file` are not saved to a file and their receipt says to run them again), or holding an image, reads as a `[too large]` receipt naming its saved file. A rewrite also takes the newest agent directory; between rewrites an agent keeps the directory it was last written with, so a spawn, retirement or description change does not rewrite every agent's transcript (`list_agents` is always current). Among steps not yet compacted, a rewrite leaves at most `WORK_IMAGES_KEPT` (3) images showing; older ones read as `[image: <path> cleared from view; read_file reopens it]`. Between rewrites images pile up like everything else, so no image clears mid-work.

The prompt is kept under `[runtime].prompt_limit_tokens - prompt_margin_tokens` (100,000 - 3,000; above 100k Anthropic prices the whole request at 5x). At a rewrite, after compaction, the work's older thinking goes if the prompt is still over (the newest turn keeps its own), then the oldest entries leave down to `prompt_trim_tokens` (20,000) under that, so the next rewrite is that much new content away. Whatever is still over then shrinks without failing the pass: the largest results read as receipts, then the largest messages are cut (`[cut]`, `get_messages` reaches the whole), and a prompt still over is sent and its excess reported. A view whose oldest entries left opens with a `[trimmed]` note naming the tools that reach them and listing the actions of steps that left before the next compaction, so they are not redone. The size is the provider's own count: each call's usage measures its whole prompt, the parts new in it share what that count adds in proportion to their estimates (prose 2.3, data 1.7 characters per token, an image 1,600), and the system and tools absorb any residual when nothing was new; only content no call has measured yet is estimated. On 2,713 logged steps the estimate of a step's new content undercounted by more than 871 tokens 1% of the time and 1,820 tokens 0.1% of the time, so the 3,000 margin covers it.

Each `response` log row carries `window`, why its prompt cost what it did: `cold` (true when no call of the agent went out in the 5 minutes before), `changed` (what changed in place since the agent's previous call, each a reason the cached prefix was rewritten from where it changed: `fixed`, `trimmed`, `compacted`, `thinking`, `receipts`, `clipped`, `reloaded`; empty when the prompt only grew), `estimate` (the window's count of the prompt) and `over` (tokens past the ceiling, normally 0). Its `usage` splits `cache_creation_input_tokens` into `ephemeral_5m_input_tokens` and `ephemeral_1h_input_tokens` (the one-hour system blocks).

Hath keeps no record of an agent's work beyond its messages and log rows (the thread is built from them, see docs/thread-api.md). Two facts outlive a restart. A pass that throws writes an `agent_logs` row of event `failure` (`{error}`), the thread's failure entry, and is reported, as a `failure` report that wakes them, to the agents whose watch waits on the failed agent (never Ankur); the same failure during an outage (request ids aside) is reported once until one of its passes finishes cleanly; tool errors never fail a pass. And when the agent goes idle, `agents.handled_seq` moves to the newest message a pass was queued for (read, or dropped by a stop): messages past it are the ones it has not finished with, which `ingest_memory`'s `source_text` and pending asks read. A restart ends all work without a word, so at boot (`src/runtime/recovery.ts`) Hath looks for agents with messages past `handled_seq`: one that logged nothing since the first of them is queued again; one that did gets a `failure` row (`interrupted by a hath restart`) and, when its last step falls within `[runtime].recovery_window_minutes` (10) of boot, a `failure` report that wakes it and names where it stopped.

`manage_agent` with `retired: true` retires an agent (`active` false): it does not run, and `POST /messages`, `send_message` and the router's send to it fail with `409 retired`. Only its parent can change it again, and only by reactivating it with `retired: false`, which brings it back with its prompt, tools and history. `list_agents` leaves retired agents out unless `show_retired` is true, and returns each agent's id, parent and `retired: true` where it applies; `descriptions: true`, or an `id` lookup, adds the directory description.

Every Dwar call sends `X-Dadi-Caller` (`hath/<agent id>`, `hath/router`) so Dwar's inference log attributes tokens; `response` logs carry the full usage including cache reads and writes.

Every system prompt starts with the shared system doctrine (`prompts/system.md`), then the charter (the agent's stored prompt), its identity, and its active children; the system carries an identity block: agent id, parent (or root). After it every agent step sends the agent doctrine (`prompts/agent.md`, the shared rules of the loop) as its own cached block (`agentBody` in `src/dwar/client.ts`); it used to be Dwar's `agent.txt`, which `/chat/agent` appended in the same place, so the request the model gets is unchanged. The tool names it uses are checked against the agent tool set (`test/agent-doctrine.test.ts`). This is prompt guidance only; nothing enforces it.

## Files

There are no attachments: a file is a plain file on the box, and a message that mentions one carries a Markdown link to it in its text, `[name](box://<absolute path>)`, each path segment percent-encoded (`src/runtime/box-link.ts`, the same encoding as Thaali's `boxLink.ts`). A link is a place, not a version, and not a read: an agent opens it with `read_file` only for what it needs. Transcripts, thread entries, message records and events hold only the text, so history windows never carry file contents.

- **Ankur's uploads** go to `~/Inbox/<yyyy-mm>/` through Nas `POST /fs/upload` (which never overwrites: a clash lands as `name (2).ext`). Clients upload through Nas themselves and send the links in `content`; `POST /messages` and `POST /router` take only `content` and refuse any other field (including the removed `attachments`) with `422 invalid_request`. The Inbox is never swept; whoever acts on a file files it into its real home and mentions the new link. Browser downloads land in `~/Inbox/Downloads/`.
- **The box layout.** The home `/var/home/dadi` has six visible folders: `Inbox`, `School` (`Semester N/COURSE CODE/`), `Projects` (one folder per idea, named as the project spells itself; its manager lays out the inside and keeps a README.md at its top), `Documents` (paperwork about Ankur), `Photos`, `Videos`. There is no scratch or backups folder: work happens in the folder it is about, build output and virtual environments live inside their project, and throwaway output goes in `/tmp`. The rules agents follow are in `prompts/system.md` (The box).
- **Long agent messages.** An agent-to-agent message past 4,000 characters (`AGENT_MESSAGE_MAX_CHARS` in `src/tools/shared.ts`) is rejected with `message_too_long` and stores nothing; the sender puts the detail in a file in the folder it is about and links it. Messages to Ankur are not capped.
- **Helper reports** link the helper's `detail` file and the files it names, which are already on the box; nothing is copied.
- **Tool results** too large for a prompt are saved under `[files].dir/results/` (see below).

Migration `0032_drop_attachments` appends a link per distinct file to every message that had bound attachments (in position order) and drops the `attachments` table, keeping `attachments_backup_20261126` and `messages_content_backup_20261126` until the links are checked. It refuses to run (and the boot migration fails) while any bound attachment is not yet a file under `~/Inbox/`. `scripts/move-attachments-to-inbox.ts` (`npx tsx scripts/move-attachments-to-inbox.ts`, with `DATABASE_URL` and the Nas config) is the one-off that gets it there: for each bound attachment it reads the file (or, for a row that still holds bytes, those bytes), uploads a copy to `~/Inbox/<yyyy-mm>/` for the month of its message through Nas (never overwriting), checks the copy's SHA-256, and only then points the row's `path` at it; rows already in the Inbox are skipped, so a rerun finishes what a crash left. Old files under `.dadi/attachments/` are left in place. Run it after Nas has `/fs/upload` and before the hath image carrying 0032 starts.

## Tools

Tools are code. `src/tools/registry.ts` lists every tool defined by a zod schema and a handler, and `src/runtime/tool-set.ts` declares the whole tool set of an agent and of the router. Every agent has the same tools, and a call to a tool it does not hold is an error that lists the ones it holds; there are no grants, no usage text and no tool tables (the old `tools` and `agent_tools` tables are kept, renamed `*_retired_20261029`, for Ankur to drop). Hath has no tools for Nas host ops, device surveys, the vault or Yaad's correction history: the vault belongs to the helpers, and a history tool comes back if one is needed.

### Yaad (memory)

Every agent holds the two memory tools, so each agent reads and writes memory itself; there is no memory agent to hand facts to.

| tool | Yaad route | when to use |
| --- | --- | --- |
| `recall_memory` | `POST /recall` | anchor on a `query` (by meaning), `from` node ids, or exact filters (`kind`, `name`, `hub`, `occurred_*`, `closes_from`/`closes_to`, `relevant_on`), then walk `hops` links out; the result's `courses` says which courses were checked against their source today |
| `ingest_memory` | `POST /ingest` | store a fact, event, or scheduled meeting about Ankur's world, and every calendar write: scheduling time, moving or cancelling one session, its outcome, and its notes |

`ingest_memory` sends `source: "agent"`, `agent_id` = the calling agent, `occurred_at` stamped from the clock and `source_text`, every message Ankur sent the caller past its `handled_seq` (the ones its work in progress was started or joined by), joined by blank lines (none when there is none), so Yaad records which agent wrote every node. A worker agent is not offered it: it reports to the agent that owns the domain, which stores what matters. Lessons about how sites, accounts, and repos behave stay in agents' transcripts, not memory.

There are no planner tools: Ankur's timeline is Yaad's plans, so agents schedule, reschedule, record outcomes and add session notes through `ingest_memory`, and read the schedule with `recall_memory` date filters.

### Helpers (browser and terminal)

Browser and terminal work is done by helpers in Nas (`nas/service/helpers`), not by agents and not by Hath: a helper is a charter and a loop on Dwar `/chat/complete` that works on one tab of a browser workspace or drives one shell; terminal tasks live in Nas as `task/terminal/<id>` and each browser run, which is atomic and ends with its result, as `task/browser/<id>`. Nothing in Hath drives a browser or a terminal, and no tool takes a browser or terminal id. Agents reach helpers through these tools, thin calls to Nas's Tasks API (`src/tools/helper/tasks.ts`, `src/nas/client.ts`):

| tool | Nas route | notes |
| --- | --- | --- |
| `steer_browser({message?, tab?})` | `POST /tasks/browser`, `GET /tasks/browser/tabs` | with a message: no `tab` runs the job in a new tab in the agent's own workspace, a `tab` (the tab's own id in Nas's web tree) continues on it; returns `{ tab }` at once and the result arrives as a report. A tab that expired (one hour after its last use), was evicted or closed fails the call as an ordinary error: steer again without `tab`. Without a message it lists the agent's open tabs: handle, domain, title, minutes since last use, working |
| `steer_terminal({id?, message, workdir?})` | `POST /tasks/terminal` or `.../{id}/steer` | the same; `workdir` is the new task's starting directory |
| `stop_task({id})` | `POST /tasks/terminal/{id}/halt` | halts one terminal task; a later steer revives it with its history; recorded as a `stop` activity row. A browser run has no stop (a stop of the agent interrupts its working runs through the same route and drops their reports); `POST /agents/{id}/sessions/{task}/halt` on a browser run interrupts it (Nas `POST /tasks/browser/{id}/interrupt`) |
| `list_terminals` | `GET /tasks` | the caller's own terminal tasks (`all: true` for everyone's, with owner): id, status (stopped included), purpose, current directory, minutes idle |

A helper's report (terminal: `done`, `needs_input`, `failed`, `stopped`; browser: `done`, `needs`, `failed`, `did_not_finish`, `interrupted`, with the `tab` to steer again in its header; it carries `hosts`, the hosts the helper navigated to, which become the subject of the agent's `site_read` activity row; a stopped one reads "Helper stopped", with "(by X)" only when Nas's report carries `stopped_by`) reaches the agent that steered it as a `helper_result` (a message from the agent to itself) that wakes it, with the answer, a `Not read: <source>: <symptom>` line for each source the helper could not read (never cut or refused), links to its `detail` file (any length, already a file on the box) and to the files it names (`src/runtime/helper-reports.ts`). Hath follows Nas's `GET /events` stream and reconciles from `GET /tasks` (`last_report`) on boot and after every reconnect, because the stream has no replay. A report is delivered once: the table `delivered_reports` holds, per task, the time of the newest report delivered, and a report no newer than that is skipped. Reports are compared by the time they carry, not their number, which Nas restarts from 1. A crash between a message and its mark delivers that report again. `GET /agents` reads each agent's `sessions` (the tasks it owns or last steered) from `GET /tasks` on every call.

**Agent browser workspaces.** Nas keeps one browser workspace per agent that has browsed (its sign-ins live in it) and never calls hath, so hath tells Nas when an agent goes (`src/runtime/agent-workspaces.ts`). The trigger is retirement: `manage_agent` with `retired: true` (an agent retiring itself or its parent retiring it) calls `DELETE /web/agent-workspaces/{agent_id}` in the background after the row is updated; Nas halts the agent's awake browser tasks and deletes the workspace, tabs and profile, and answers `removed: false` when there is none, so a repeat is harmless. Stopping an agent (`POST /agents/:id/stop`) or halting a task is never a retirement and touches no workspace. Reactivating a retired agent starts it with a fresh workspace and signed-out sites. A failed call is logged `agent_workspace_remove_failed` and not retried. Hath has no operation that deletes an agent row. Nothing else deletes a workspace: at start, after the helper-report follower is up, hath only reports in the background (`agent_workspace_report`: counts of Nas workspaces whose agent is active, retired or has no row, with the first few retired and unmatched ids; `agent_workspace_report_skipped` when a read fails). Workspaces of agents retired before this existed stay on disk, hidden because Nas does not mark them live.

### Files

Instant tools through Nas's `/fs` API (`src/tools/files/files.ts`); there is no terminal in the path.

| tool | notes |
| --- | --- |
| `read_file({path, offset?, limit?, pattern?})` | text, a PDF as text, an image shown to the agent directly as an image block (after a line with its path and size; the log, thread entries and events keep only the receipt `[image: <path>, <type>, <size>]`); text and PDFs page by characters with `total_chars` and `next_offset`, or `pattern` for matching lines with numbers. Files over 10 MB and other binaries are refused |
| `find({name?, text?, path?})` | `name` globs file names at any depth, `text` greps contents (filtered by `name` when both are given); matching lines carry line numbers and long lines are clipped |
| `write_file({path, content})` | creates or replaces a file |
| `edit_file({path, old, new})` | exact replacement; fails and changes nothing unless `old` occurs exactly once |

A PDF is turned into text once by the box's `pdftotext -layout`, run in a terminal Nas opens for the call and closes after, into `<files.dir>/pdf/<sha1 of the PDF>.txt`; later reads use that file.

### Watches and async tools

Work that ends with something pending records a watch in `watches` (one row per agent: the agents it asked that have not replied and the helper tasks it steered that are still working, since, due). The awaited helper report or message wakes the agent by itself and drops the watch; on timeout the scheduler's tick wakes it with facts (a task's status and minutes since it last did anything; an agent's minutes since its last logged activity and whether it has run since it was messaged). The agent's next real work drops any watch left. `GET /agents` shows `running.waiting_on` (`targets`, `since`, `wakes_by`).

A call whose service decides a request is too slow to wait for (`control_device`) returns `{ pending: <call id> }` at once and runs in the background; its result, or its failure, arrives as a `tool_result` that wakes the agent through the same path as a helper report (`src/runtime/rewake.ts`). Results over 4,000 characters arrive as their opening and the path of a file holding them whole. Each running call is a row in `pending_async`; a Hath restart loses the call itself, and at boot every leftover row is reported to its agent as lost so it can check and run it again. `control_device` reads Ghar's run every 2 seconds with no deadline; a failed read, 408 and 429 included, is logged (`control_follow_failed`) and retried with a wait growing to 60 seconds, Ghar's 404 (it no longer knows the run) or another 4xx refusal ends it with that message (Ghar has no route to cancel a run, so stopping the agent leaves its run going), a call that throws unexpectedly reports the error to the agent, and stopping the agent ends the follow without waking it. `ingest_memory` runs in the call and returns what Yaad stored (a result over 4,000 characters shows its opening and the file holding it whole); several `ingest_memory` calls in one turn go to Yaad as one request with their texts joined by blank lines, the first call carrying the result and the others pointing at it.

### Files on the box

Everything Hath keeps as a file lives under `[files].dir` (`/var/home/dadi/.dadi`) and is written through Nas: `results/<tool_use_id>.txt` (a tool result over 400 characters, saved whole; the transcript's `[too large]` receipts name the path, and `read_file` reopens it; `read_file`, `find_files`, `yield` and `wait` results are not saved) and `pdf/` (above). `results/` and `pdf/` are caches: a daily sweep (`src/runtime/retention.ts`, run from the scheduler tick) deletes the files in them older than `[files].cache_retention_days`. Nas's filesystem API has no stat or delete, so the sweep lists and removes through a Nas terminal.

### Ghar (house)

Tools over Ghar's HTTP API (`src/tools/ghar/`). 

| tool | notes |
| --- | --- |
| `get_device` | the house's devices with capabilities and state (each value with `changed_at`): all of them, or the `device_ids` given |
| `control_device` | a request in plain words; Ghar's own model loop finds the devices and runs the commands, attributed to the calling agent. Answers in the call when Ghar settles within 8 seconds, otherwise `{pending}` and the answer wakes the agent that asked |

### Devices (desktop and phone apps)

Hath keeps the reverse-RPC gateway for the apps (`DeviceGateway`): presence heartbeats at `POST /devices/presence`, commands over SSE `device_command`, results at `POST /devices/commands/:id/result`, and the router's `device_open_chat`. No agent tool reads a device now; the `device_get_*` surveys were removed and can be rebuilt on the gateway.

### Hath (meta)

| tool | notes |
| --- | --- |
| `spawn_agent` | create a child (a root when the router calls it) with its required `icon`; makes an agent a manager |
| `send_message` | `{to, content}`; `to` is `"ankur"` or an agent id (see One send path) |
| `manage_agent` | retire yourself or a direct child, or reactivate a retired direct child (immutable ids) |
| `modify_agent_prompt` | exact-match `old_string` → `new_string` edits to your own or a direct child's prompt, its `description` and its `icon`; all apply or none (times live in reminders, not prompts, by convention only) |
| `get_agent` | id, system prompt, icon, parent and active flag of any agent; `section` (a charter heading's title) returns only that heading down to the next of its level, subsections included, as `section` (`404 section_not_found` names the headings, `404` says when a charter has no ATX headings, `409 section_ambiguous` names repeated titles by path and line and `Parent > Title` picks one; fences, closing #s and indented code follow CommonMark). Reading yourself returns no charter, which your system prompt holds |
| `get_logs` | activity (`response` / `tool_result`) for self or a direct child (any named agent for the router, which never reads its own) |
| `get_messages` | message history for self or a direct child, newest first: `with` (an agent id or `ankur`), `search`, `since`, `before`, `limit` (max 100), `next_before`; the router names the agent and alone may add utterances (`include_utterances`) |
| `set_reminder` | set a reminder of your own, once (`in`, `at`) or on a cadence (`every`), or change the one its `id` names (a `title` only names it); see [docs/reminders-api.md](docs/reminders-api.md) |
| `list_reminders` | `{agent_id?, include_ended?}`: an agent's reminders, soonest first |
| `cancel_reminder` | `{id}`: end one of your own reminders |
| `my_activity` | `{kind?, host?, since?, agent_id?}`: what an agent did, newest first, from hath's activity record |

## Agent icons

`src/agent-icon.ts` holds the catalogue (`AGENT_ICONS`, version `AGENT_ICON_CATALOGUE_VERSION`), served as `GET /icons` `{ version, icons }`. Keys are client-agnostic names (`graduation-cap`, `dollar`), only ever added, and a new key ships to Thaali and Khisso (whose tests cover every key) before it ships here with a version bump. The contract is `planner-ui-2026-11-15/agent-presence-contract.md` in the workspace.

Every agent has an icon, required and never defaulted: `agents.icon` is NOT NULL (migrations `0033_agent_icon` added it, `0034_agent_icon_not_null` made it required), `spawn_agent` takes one, and a row without one is refused by the database. Migration 0034 fails the boot with a message naming the agents if any row still has no icon; it never fills one in, so set those by hand and boot again.

## Persistence

Migration `0031` made every agent one loop: `agent_logs` and `pending_async` lost their lane column (the router's log rows are the ones with a null `agent_id`), the rows the old front desk wrote moved to `agent_logs_process_backup_20261114`, and `jobs.answer_noticed_at` recorded that an agent was told its answer time passed (gone with `jobs` in 0038).

`agents`, `agent_logs`, `messages`, `reminders`, `agent_activity`, `helper_steers`, `thread_reads` (how far Ankur has read each agent's thread), `delivered_reports`, `pending_async` and `watches` survive restart. `messages.kind` is `message` (someone wrote it), `helper_result`, `tool_result`, `watch` and `failure` (hath's word to an agent: a helper's report, an async result, a wait that timed out, work that stopped with its reason; from the agent to itself, except a failure of a waited-on agent, from that agent), `reminder` (a reminder's firing: from the agent to itself, its text the note, `reminder_title` the reminder's title for the agent's label) or `utterance` (Ankur to the router). Every inbound message starts the recipient's work or joins its work in progress; an agent's own messages never fold back into its transcript as arrivals, and a pass with nothing new since the agent last yielded makes no model call. `helper_steers` names the agent that last steered each task, so a stop halts the agent's working tasks and a report reaches it. `agent_activity` is what an agent did, written by hath from tool results: `site_read` (a browser helper's report: hosts, task, outcome, the start of its answer), `store` (nodes an ingest created or changed, with local closes), `recall_digest` (a recall by `relevant_on`: the tasks due that day and later), `send`, `reminder` (set, changed, cancelled, fired) and `stop`. `messages` is the source of truth for human-agent chat; with `agent_logs` it is the agent's transcript (see The agent loop). Nothing is summarized: what leaves the view stays in `messages` and `agent_logs`, which `get_messages` and `get_logs` read. Facts about Ankur live in Yaad; the prompt holds only the agent's purpose. Each `agent_logs` row is one of: `response` (one model call's full output: `provider`, `stop_reason`, `usage`, and `content` blocks in provider order: `thinking` / `redacted_thinking`, `text`, `tool_use`), written before its tools run; `tool_result` (one tool's outcome: `tool_use_id`, `name`, `content`, `is_error`, plus audit fields such as `browser_id`; a `send_message` result carries the `message_id` it produced); `failure` (a pass stopped on an error: `error`). Messages are never copied into the log: speech lives in `messages`. Locks, windows, steer/intent queues and the event stream do not survive. Single-process only: do not run replicas sharing the DB and expecting pass serialization.

Migration `0038_rolling_transcript` removed jobs, message statuses, answer-by and wake reasons, and renamed `wakes` to `runs` (with its constraints and indexes, and `wake_id` to `run_id` on `messages` and `agent_logs`). Every value it drops is first copied into a `*_backup_20261201` table keyed by row id: `jobs_backup_20261201` (whole), `messages_jobs_backup_20261201` (`kind`, `status`, `job_id`, `sent_by`, `wake_id`), `messages_reminders_backup_20261201` (each old firing's kind and text), `agent_logs_jobs_…`, `agent_activity_jobs_…`, `helper_steers_jobs_…`, `reminders_jobs_…`, `watches_jobs_…` and `wakes_reasons_backup_20261201`. Old firings (the self-notices that opened a schedule wake, or that read `[Reminder …]` or `Your reminder/routine "…" fired`) become `reminder` messages titled from the reminder or the title they quote, with the label cut, and a cadence's "fired" line replaced by its note while the reminder exists. A message an agent sent Ankur is stamped with the run that was open for the sender when it was written. The tables stay until Ankur drops them.

Migration `0039_drop_runs` removed runs: the `runs` table and `run_id` on `messages` and `agent_logs`. Each run that ended on an error became a `failure` log row (the run's id, at its end), and `agents.handled_seq` was set to the newest message to each agent outside a run the deploying restart left open, so boot recovery finds that run's messages. Everything it drops is first copied: `runs_backup_20261203` (whole), `messages_runs_backup_20261203` and `agent_logs_runs_backup_20261203` (`id`, `run_id`). The tables stay until Ankur drops them.

**Reminders.** A reminder (`reminders`) is an agent's own later note to itself, one-shot or recurring, set with `set_reminder`: a note it wrote for itself, an optional title (a proper title, not unique; a reminder is addressed by id), a recurrence (set local times daily or on some weekdays, or an interval, optionally with `max_runs` and an `until` instant after which it ends; served as kind `daily`, `weekly` or `interval`; wall times in the box's zone, kept across daylight saving). Each firing delivers its note as a `reminder` message from the agent to itself, which starts a run or joins the one in progress like any message. The scheduler ticks from `[schedule].tick_seconds` and takes due rows at most once; a run missed while Hath was down fires once. The design, the tool and the API for the apps are in [docs/reminders-api.md](docs/reminders-api.md).

## Routes

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/health` | `{ "status": "ok", "started_at": "<iso>" }` — process identity only; not a chat epoch |
| `POST` | `/router` | Ankur → router: runs the router until it yields; returns the messages it sent |
| `GET` | `/router` | `{ "routing": boolean }`: true from the moment `POST /router` accepts an utterance until it finishes or fails |
| `POST` | `/messages` | user → agent; a file goes in `content` as a `box://` link |
| `GET` | `/threads` | human↔agent conversation summaries (active agents only), each with `unread` (the agent's messages to Ankur after `read_seq`, hath's reports left out) and `read_seq` (null until read) |
| `GET` | `/agents/:id/messages` | durable human-thread messages (`since_seq`, `limit`) |
| `GET` | `/agents/:id/thread` | the agent's history: its messages with Ankur and, between them, its work as "worked for" blocks with their entries (turns, arrivals, failures) inline; `?limit` (default 100, max 500) units per page, newest first, `before` the opaque `next_before` of the page after: `{ items, next_before }`. Contract and grouping rules: [docs/thread-api.md](docs/thread-api.md). `422 invalid_cursor` |
| `POST` | `/agents/:id/read` | `{ seq }`: Ankur has read the thread through `seq`; the mark only moves forward, `seq` past the newest message is `422`; returns `{ agent_id, read_seq, unread }` and emits SSE `thread_read` so every device clears it |
| `GET` | `/events` | SSE live events; no replay. `schedules_changed` fires when a reminder is set, changed, cancelled or fired, and names no schedule: clients refetch the lists they show; `sessions_changed` fires when a helper task is steered, reports, or Nas says its task list changed (the `sessions` on `GET /agents`); `message {agent_id, from_agent_id, to_agent_id, content, seq, kind?, at}` (`kind` on every kind but `message`); `work_changed {agent_id, at}`: the agent's work changed, so clients refetch the thread's newest page (at most once a second per agent while it works, and at once when it goes idle; see docs/thread-api.md); `agent_presence {agent_id, presence, at}` sends an agent's changed presence (see Presence); `agent_thought {agent_id, step, text, thinking, seq, reset?, at}` carries a running model call's summarized thinking (see The agent loop) |
| `GET` | `/icons` | `{ version, icons }`: the icon catalogue, in order (see Agent icons) |
| `GET` | `/agents` | all agents (each with `icon` and `presence`) + `running` (`working`: whether it has work in progress; `waiting_on`: `{targets, since, wakes_by}` or null) + `sessions` (Nas helper tasks) |
| `GET` | `/agents/:id` | agent and children |
| `POST` | `/agents/:id/stop` | Ankur's stop of the agent (see Stop): returns `{ stopped_tasks: string[], halt_failed: { task: string, error: string }[] }` and emits `sessions_changed` |
| `GET` | `/agents/:id/logs` | per-agent activity (`response` / `tool_result` rows; `event`, `limit`) |
| `GET` | `/agents/:id/logs/:log_id` | `{ log }`: one raw log row of that agent, whole; `404 log_not_found` |
| `POST` | `/agents/:id/sessions/:task_id/halt` | `task_id` is the URL-encoded `task/<kind>/<id>`; halts a Nas task the agent owns or last steered (`haltTask`) and returns `{ task }` (the `sessions` shape, status `stopped`); emits `sessions_changed`. `404 task_not_found` (unknown, or not this agent's, or Nas 404), `409 task_conflict` (Nas 409), Nas failures stay `502 nas` |
| `GET` | `/agents/:id/sessions/:task_id/log` | `?after_seq` (default 0), `limit` (default 200, max 1000); `task_id` is the URL-encoded `task/<kind>/<id>`. Passes Nas's helper log through: `{ task, entries, next_seq }`, `next_seq` the next page's `after_seq` or null on the last. An entry is `{ seq, at, agent, type }` plus, per `type`: `steer` `{ from, message, held, start }`, `turn` `{ ms, stop_reason, usage, thinking, text, calls: [{ id, name, input }] }`, `result` `{ tool_use_id, name, is_error, chars, head, ms }`, `state` `{ status, reason }`, `report` `{ state, text, files }`; an unknown type is `502 nas`. Ownership: a task in the live `sessions` must be the agent's (owned or last steered); a forgotten task (the log outlives it) is readable only when some entry of its first page (up to 1,000) has `agent` or, on a `steer`, `from` equal to the agent. `404 task_not_found` (foreign, no log, or Nas 404), `422` (bad query or Nas `invalid_request`), Nas failures stay `502 nas` |
| `GET` | `/agents/:id/reminders` | `{ reminders }`: the agent's reminders, one list, next run first (shape in docs/reminders-api.md) |
| `DELETE` | `/reminders/:id` | cancel a reminder as Ankur |
| `GET` | `/logs` | cross-agent audit trail |

Unknown request fields are a 422. No CORS — clients use Tauri HTTP (or equivalent) outside the browser sandbox.

## Tracked removals

- `messages_notice_backup_20261217` (migration `0042_message_kinds`, which split `notice` into `helper_result`, `tool_result`, `watch` and `failure` by content, BRIDGE-tagged in the SQL): drop it once Ankur confirms the threads read right after the rollout, and delete the migration's comment tag with it. Last step of the message-kinds task.
