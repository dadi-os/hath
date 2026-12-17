# Thread

An agent's **thread** is its whole history as Ankur sees it: the messages between him and the agent and, between them, everything the agent did, bunched into "worked for" blocks. Hath builds it from the agent's log history and serves it in pages, newest first, each work block with its entries inline, so Thaali and Khisso render one list, load nothing per block, and know nothing of how the runtime schedules work.

## History

The agent's history is one sequence of **units** in time order:

- a **thread message**: a message of kind `message` between Ankur and the agent, either way; the router's sends count as Ankur's;
- a **turn**: one model call of the agent (thinking, text, tool calls);
- an **arrival**: a message that reached the agent and is no thread message: another agent's message, a reminder firing, or one of Hath's reports (`helper_result`, `tool_result`, `watch`, `failure`);
- a **failure**: the agent's work stopped on an error (a failed model call, or a Hath restart that cut it).

Thread messages split the history: everything between two adjacent thread messages is one **work block**, and the block after the newest message is the **trailing block**, which grows while the agent works. Every unit lands by its own time. Ankur's message that arrives while the agent works starts a new block, and so does the agent's own message to him: what the agent does after either lands after it. At the same microsecond, messages (thread messages and arrivals, by `seq`) come before turns, and turns before failures. Messages between agents that the agent sent, utterances to the router and reports to other agents are never in its thread.

## `GET /agents/:id/thread?limit&before`

`200 { items: ThreadItem[], next_before: string | null }`

```ts
type ThreadItem =
  | { type: "message"; message: MessageRecord }
  | {
      type: "work";
      id: string;            // stable: "work-<seq>" (the thread message it follows) or "work-start" (work before the first)
      from_at: string;       // when its first work began
      to_at: string | null;  // when its last work ended; null while it runs
      active_ms: number;     // time spent working, idle gaps left out
      tool_calls: number;    // tool calls its turns made, `yield` left out
      usage: { calls: number; input_tokens: number; output_tokens: number; cache_write: number; cache_read: number };
      running: boolean;      // the agent is working in this block now
      failed: boolean;       // its newest entry is a failure
      entries: WorkEntry[];  // the block's entries on this page, oldest first
      in_flight: InFlight | null; // the model call the agent has out, on the running block; null otherwise
    };

type WorkEntry =
  | {
      ord: number;            // from 0 in the block, oldest first
      at: string;
      type: "turn";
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
  | { ord: number; at: string; type: "message"; message: MessageRecord } // an arrival
  | { ord: number; at: string; type: "failure" };

type InFlight = { step: number; thinking: string; started_at: string };
```

`MessageRecord` is the shape `GET /agents/:id/messages` uses: `{ id, seq, kind, from_agent_id, to_agent_id, content, reminder_title, created_at }`. A reminder firing is an arrival (an entry of `type: "message"` inside its work block, `kind: "reminder"`, `content` the note) whose `reminder_title` is the plain title the reminder is called ("Weekly content batch"), or null when it had none; it is null on every other kind. A client shows the title, not the note, as the reminder's line, outside the "worked for" summary. The other arrivals of Hath's own (`helper_result`, `tool_result`, `watch`, `failure`) carry their text in `content` (a `failure`'s is its reason); a client shows them quietly and inline, a `failure` in a muted tint.

### Pages

- A page is the newest `limit` units (default 100, max 500) older than `before`, or the newest of all when `before` is absent. Items are oldest first within the page. Each thread message counts one, and so does each entry.
- `next_before` is the opaque cursor for the page before this one; null on the oldest page. A client shows a "View more" control at the top of the thread while it holds a non-null `next_before`, and loading it prepends the older page.
- A page holds a work item for every block it holds an entry of, with only those entries. A long block spans pages: its newer entries on the newer page, its older ones on the older page, under the same `id`. The block's summary (`from_at` through `failed`) always covers the whole block, whichever page it comes on.
- The newest page ends with the trailing block when it exists. A block exists only when it holds at least one entry, or the agent is working in it (a running block may have no entries yet, right after Ankur's message).
- An agent with no thread messages has one block, `work-start`.
- `result.content` is cut to 8,000 characters (`truncated`, `chars` the full length); the whole row is `GET /agents/:id/logs/:log_id`.
- Errors: `404 not_found` (unknown agent, as on every agent route), `422 invalid_cursor` (a `before` that is not one Hath gave), `422 invalid_request` (any other bad query or unknown field).

### Holding pages

Every item has a key: a message its `seq`, a work block its `id`, an entry its block's `id` and its `ord`. A client merges each page it fetches into what it holds by key, ordering by the thread's own order (a block sits right after the message it follows, `work-start` first; entries by `ord`):

- A work item's summary and `in_flight` replace the held ones.
- A work item's entries replace the held entries of that block from its lowest `ord` on. (A row written late can shift the trailing block's newest `ord`s by one; the next fetch corrects them this way.)
- A refetched newest page joins what is held only when it holds the newest unit the client held (by key). Otherwise more happened than one page holds: drop what is held and keep the new page and its `next_before`.

## Field rules

- `entries` hold every turn, arrival and failure of the block; thread messages are never repeated there.
- **Times.** A turn's work begins when the event before it happened (the agent's previous log row or the newest message that reached it, whichever is later) and ends with its last tool result (its own row when it called no tool). `from_at` is when the block's first work began (or its first entry, when that is earlier), `to_at` when its last work ended (or its last entry); `to_at` is null while the block runs.
- `active_ms` sums the block's turns, each from its beginning to its end, and, while the block runs, the time since its newest event. Idle time between stretches of work does not count.
- `tool_calls` counts the calls the turns asked for, `yield` excluded: `yield` only marks the end of a turn, and clients neither show nor count it.
- `usage` sums the block's turns; `calls` is how many.
- `running` is true on at most one block, the trailing block, while the agent works.
- `failed` is true when the block's newest entry is a failure: its work last stopped on an error and nothing came after.
- `in_flight` is the model call the agent has out while its block is `running`: its summarized thinking so far (newest 32 KB). Null on every other block and when no call is out.
- `id` stays the same while the block grows and after the next message closes it. Entries are in time order; `ord` is stable as the block grows (see Holding pages for the one exception).

## Live events (`GET /events`)

| event | payload | client does |
| --- | --- | --- |
| `message` | `{ agent_id, from_agent_id, to_agent_id, content, seq, kind?, at }` (`kind` on every kind but `message`) | a thread message (kind absent, one party null) closes the trailing block: refetch the newest page |
| `work_changed` | `{ agent_id, at }` | refetch the newest page. Sent at most once a second per agent while it works (a turn or tool result written, something reached it, work began) and at once when it goes idle |
| `agent_thought` | `{ agent_id, step, text, thinking, seq, reset?, at }` | the live thinking of the model call in flight (see below) |
| `agent_presence` | `{ agent_id, presence, at }` | the agent's live status (README, Presence) |
| `schedules_changed`, `sessions_changed` | `{ at }` | unchanged |

**Live thinking.** Hold at most one thought per agent. An `agent_thought` with a different `step`, or with `reset`, replaces what is held; one with the same `step` replaces it when its `seq` is higher. `thinking` is the whole thinking so far, so any single event is enough to show it. On a refetched newest page, set the held thought from the running block's `in_flight` (no running block, or a null `in_flight`, drops it): that is how a written step stops showing as live. `step` numbers the agent's model calls; it never repeats for an agent while Hath runs, and Hath restarting drops the event stream, so a client that reconnects drops what it holds.

## Built from the log

The thread is built from `messages` and `agent_logs` alone (failures are `failure` log rows); Hath keeps no other record of an agent's work, and nothing in the API names a stretch of it.

## Performance

A page reads the newest `limit + 1` units before the cursor from `messages` (`messages_to_agent_id_seq_idx`, `messages_from_agent_id_seq_idx`) and `agent_logs` (`agent_logs_agent_id_created_at_idx`, ids and times only), then, for the blocks the page touches, their timing and totals from the thread message before the page to the one after it (usage, tool names and row times, no bodies), and whole rows only for the page's own entries (results by `agent_logs_tool_use_id_idx`). No new index.
