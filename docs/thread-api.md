# Thread

An agent's **thread** is its whole history as Ankur sees it: the messages between him and the agent, and between them the agent's work, bunched into "worked for" blocks. Hath groups it, so Thaali and Khisso render one list and know nothing of how the runtime schedules work.

## Items

`GET /agents/:id/thread` returns items oldest first. An item is a **message** or a **work** block.

```ts
type ThreadItem =
  | { type: "message"; message: MessageRecord }
  | {
      type: "work";
      id: string;            // stable: "work-<seq>" (the thread message it follows) or "work-start" (work before the first)
      from_at: string;       // when its first stretch of work began
      to_at: string | null;  // when its last ended; null while it runs
      active_ms: number;     // time spent working, gaps between stretches left out
      tool_calls: number;    // tool calls made, `yield` left out
      usage: { calls: number; input_tokens: number; output_tokens: number; cache_write: number; cache_read: number };
      running: boolean;      // the agent is working in this block now
      failed: boolean;       // the block's latest stretch of work ended on an error
    };
```

- A **thread message** is a message of kind `message` between Ankur and the agent, either way; the router's sends count as Ankur's. Messages between agents, notices, reminders and utterances are never thread items. `MessageRecord` is the shape `GET /agents/:id/messages` already uses: `{ id, seq, kind, from_agent_id, to_agent_id, content, created_at }`.
- A **work block** is everything the agent did between two adjacent thread messages: its model turns (thinking, text, tool calls). The block after the newest message is the trailing block, which grows while the agent works.
- **Where work lands.** Work is placed by when its stretch began, not by when each turn was written, so a reply and the turn that ends the stretch after it stay in one block ahead of the reply. Ankur's message that arrives while the agent works starts a new block: what the agent does after reading it lands after his message. The agent's own message to Ankur never splits work.
- **No empty blocks.** A block exists only when it holds at least one model turn, or the agent is working in it, or its work failed before any turn was written.
- `active_ms` sums the stretches of work in the block, each from its start (or Ankur's message that split it) to its end, or now while it runs. Idle time between stretches does not count.
- `tool_calls` counts the calls the turns asked for, `yield` excluded: `yield` only marks the end of a turn, and clients neither show nor count it.
- `usage` sums the block's model turns; `calls` is how many.
- `running` is true on at most one block: the one the agent's work in progress lands in (the trailing block, unless the work in progress began before Ankur's newest message and no message of his arrived in it since; see above).
- `failed`: of the stretches that ended in this block, the latest ended on an error (a failed model call, or a Hath restart that cut it).
- `id` stays the same while the block grows and after the next message closes it.

### `GET /agents/:id/thread?limit&before`

`200 { items: ThreadItem[], next_before: string | null }`

- A page is `limit` thread messages (default 30, max 100), newest first by page and oldest first within it, with the work blocks between them; the newest page (no `before`) ends with the trailing block when it exists. An older page holds the block before each of its messages; the block after its newest message is on the newer page.
- `before` is the opaque `next_before` of the previous page; `next_before` is null on the oldest page. A page's first item may be a work block (the work before its first message).
- An agent with no thread messages has one page: its work, as a single `work-start` block.
- Errors: `404 not_found` (unknown agent, as on every agent route), `422 invalid_cursor` (a `before` that is not one Hath gave), `422 invalid_request` (any other bad query or unknown field).

## Work detail

### `GET /agents/:id/work/:work_id?limit&before`

`200 { entries: WorkEntry[], next_before: number | null, in_flight: InFlight | null }`

```ts
type WorkEntry =
  | {
      ord: number;            // from 0 in the block, oldest first; stable as the block grows
      at: string;
      type: "turn";           // one model call
      usage: { input_tokens: number; output_tokens: number; cache_write: number; cache_read: number };
      thinking: string | null;
      text: string | null;
      calls: Array<{
        id: string;
        name: string;
        input: unknown;
        log_id: string | null;   // null until the result is logged
        result: { content: string; is_error: boolean; truncated: boolean; chars: number } | null;
      }>;                       // `yield` calls left out
    }
  | { ord: number; at: string; type: "message"; message: MessageRecord }; // what reached the agent that is not a thread message: another agent's message, a reminder firing, Hath's notice

type InFlight = { step: number; thinking: string; started_at: string };
```

- `work_id` is a work item's `id`. A page is the newest `limit` entries (default 100, max 500) before `before` (an `ord`), oldest first; `next_before` is the `ord` to pass for the page before it, null when this page reaches `ord` 0. A block's work can run for hours, so a client opens it on its newest entries and loads earlier ones on demand.
- Entries are in time order; a message precedes a turn of the same millisecond. Thread messages are never repeated here.
- `result.content` is cut to 8,000 characters (`truncated`, `chars` the full length); the whole row is `GET /agents/:id/logs/:log_id`.
- `in_flight` is the model call the agent has out while the block is `running`: its summarized thinking so far (newest 32 KB). Null otherwise.
- Errors: `404 not_found` (unknown agent, as on every agent route), `404 work_not_found` (a `work_id` that names no thread message of this agent), `422 invalid_cursor` (a `before` that is not an `ord`), `422 invalid_request`.

## Live events (`GET /events`)

| event | payload | client does |
| --- | --- | --- |
| `message` | `{ agent_id, from_agent_id, to_agent_id, content, seq, kind?, at }` | a thread message (kind absent, one party null) appends to the thread and closes the trailing block: refetch the newest page |
| `work_changed` | `{ agent_id, at }` | refetch the newest thread page and, if open, the trailing block's `/work`. Sent at most once a second per agent while it works (a turn or tool result written, something reached it, work began) and at once when it goes idle |
| `agent_thought` | `{ agent_id, step, text, thinking, seq, reset?, at }` | the live thinking of the model call in flight (see below) |
| `agent_presence` | `{ agent_id, presence, at }` | unchanged |
| `schedules_changed`, `sessions_changed` | `{ at }` | unchanged |

**Live thinking.** Hold at most one thought per agent. An `agent_thought` with a different `step`, or with `reset`, replaces what is held; one with the same `step` replaces it when its `seq` is higher. `thinking` is the whole thinking so far, so any single event is enough to show it. On `work_changed`, set the held thought from the refetched `/work`'s `in_flight` (null drops it): that is how a written step stops showing as live. `step` numbers the agent's model calls; it never repeats for an agent while Hath runs, and Hath restarting drops the event stream, so a client that reconnects drops what it holds. Until the cleanup ships, `agent_thought` also carries `run_id` and `step` restarts at 1 with each stretch of work; ignore `run_id`, and the `in_flight` rule above covers the restart.

## What is gone

Clients no longer read runs: `GET /agents/:id/runs`, `GET /agents/:id/runs/:run_id`, `run_started`, `run_ended`, `run_activity` and `run_id` on `agent_thought` and on log records are removed once both apps read `/thread`. Hath keeps its `runs` table as internal bookkeeping (run lock, restart recovery, reply detection, failure reports, `ingest_memory` source text). The router's own `run_id` (`GET /router`, `router_*` events, `router_busy`) names a router request, not agent work, and stays.

## Performance

`/thread` reads one page of thread messages (`messages_to_agent_id_seq_idx`, `messages_from_agent_id_seq_idx`), the agent's runs overlapping the page (`runs_agent_id_started_at_idx`) and its turns in that span (`agent_logs_agent_id_created_at_idx`, reading only usage and tool names), then groups in memory. `/work` reads the same span for its block, then whole rows only for the page it returns (results by `agent_logs_tool_use_id_idx`). No new index.
