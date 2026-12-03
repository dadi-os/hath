# Client-visible changes, 2026-12-03

Every change Thaali and Khisso must take for the history-model thread (phase 1) and the removal of runs (phase 2). None of them is backward compatible, and Hath keeps no bridge: the clients and the Hath image ship in one window, in the order the rollout owner sets.

## Phase 1: the thread is the agent's history (Hath 25bedbc, contract 19b7607)

| surface | before | now |
| --- | --- | --- |
| `GET /agents/:id/thread` query | `limit` = thread messages (default 30, max 100), `before` = a message seq | `limit` = units of history (default 100, max 500), `before` = the opaque `next_before` of the newer page |
| `GET /agents/:id/thread` work item | summary only | adds `entries: WorkEntry[]` (the block's entries on this page, each with `ord`) and `in_flight: InFlight \| null` (on the running block) |
| `WorkEntry` | `turn` or `message` | adds `{ ord, at, type: "failure" }` |
| block grouping | work placed by when its run began; the agent's message to Ankur never split a block | everything between two thread messages is one block; either party's message splits it |
| `failed` | the block's latest run ended on an error | the block's newest entry is a failure |
| `GET /agents/:id/work/:work_id` | served a block's entries | removed (404) |
| `work_changed` | refetch the newest page and the open block's `/work` | refetch the newest page |
| live thinking | `in_flight` from `/work` | `in_flight` on the newest page's running block |

Paging, merging pages by key and the field rules are in [thread-api.md](thread-api.md).

## Phase 2: runs are gone

| surface | before | now |
| --- | --- | --- |
| `POST /agents/:id/stop` response | `ended_run: boolean` | `was_working: boolean` (same meaning: the agent had work in progress and it was ended) |
| `GET /router` | `{ running: [{ run_id, at }] }` | `{ running: [{ request_id, at }] }` |
| SSE `router_started`, `router_finished`, `router_failed` | carry `run_id` | carry `request_id` |
| `409 router_busy` body | `{ error: { type, message, run_id, at } }` | `{ error: { type, message, request_id, at } }` |
| queue timeout error code | `503 run_busy` | `503 busy` |
| `GET /agents/:id/logs`, `GET /logs` | rows of event `response`, `tool_result` | may also hold `pass_failed` rows (`payload.error`) |

Unchanged: `presence`, `running.working`, `agent_thought`, `agent_presence`, `message`, `work_changed`, `thread_read`, and every other route.
