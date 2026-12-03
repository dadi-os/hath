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

## Phase 2: runs are gone, with nothing in their place

Nothing run-shaped is renamed: each field below is removed, because no client reads it, or replaced by the plain fact a client does read.

| surface | before | now | why |
| --- | --- | --- | --- |
| `POST /agents/:id/stop` response | `{ agent_id, ended_run, stopped_tasks, halt_failed }` | `{ stopped_tasks, halt_failed }` | `agent_id` echoes the path and `ended_run` was read by no client; `halt_failed` drives the stop toast |
| `GET /router` | `{ running: [{ run_id, at }] }` | `{ routing: boolean }` | the router routes one utterance at a time, so clients only need whether it is routing |
| SSE `router_started`, `router_finished` | `{ type, run_id, at }` | `{ type, at }` | routing runs from `router_started` to the next router event; no id to match |
| SSE `router_failed` | `{ type, run_id, message, at }` | `{ type, message, at }` | `message` and `at` feed Thaali's failure toast and its log link |
| `409 router_busy` | `{ error: { type, message, run_id, at } }` | `{ error: { type, message } }` | the client keeps its draft; nothing read the id or time |
| `GET /agents/:id/logs`, `GET /logs`, `get_logs` | events `response`, `tool_result` | also `failure` (`payload.error`): a pass that stopped on an error | it is the thread's failure entry |
| queue timeout | `503 run_busy` | `503 busy` | an agent's lock wait timed out |

Client work this implies: Thaali and Khisso replace their sets of router run ids with one `routing` flag (true on `router_started` or `GET /router` `routing: true`, false on `router_finished` / `router_failed`), and drop `ended_run` (Khisso `StopResult.endedRun`, Thaali `StopResult.ended_run`) from their stop result types.

Unchanged: `presence`, `running.working`, `agent_thought`, `agent_presence`, `message`, `work_changed`, `thread_read`, and every other route.
