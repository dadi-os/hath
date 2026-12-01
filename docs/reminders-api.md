# Reminders (routines and reminders unified, 2026-12-01)

One concept, one table, one agent tool. A **reminder** is an agent's own later wake: one-shot or recurring. Routines are recurring reminders; their ids, times and history carried over unchanged.

## Model

Table `reminders`:

| column | meaning |
| --- | --- |
| `id` uuid | kept from the legacy row when migrated, so wake reasons and cancels still name it |
| `agent_id` | the owner; only it sets, changes or cancels (Ankur may delete through the API) |
| `title` | optional handle, unique per agent; the same title changes that reminder |
| `note` | what to do when it fires, written by the agent for itself (was a routine's `procedure` or a reminder's `note`) |
| `recurrence` jsonb | null for a one-shot; else `{times, days, every_minutes, max_runs}`: set local times (several per day share one note) or an interval, optionally on some weekdays, optionally for a number of runs |
| `runs` | how many times it has fired |
| `job_id` | set: each firing continues that job (reopens a done/blocked job; dropped, and a cadence ended, if the job was stopped). null: each firing opens a fresh job with no requester (`jobs.reminder_id` names the reminder) and closes the previous run's |
| `next_run_at`, `last_run_at`, `last_job_id`, `active`, `created_at` | as before |


**Firing** (scheduler tick, `[schedule].tick_seconds`): one query takes every active row with `next_run_at <= now` (index `reminders_next_run_at_idx`, partial on `active`), joined to its owner, in one transaction (`FOR UPDATE OF reminders`), at most once. A one-shot is deleted; a cadence moves to its first run strictly after now, so a box outage fires it once, not once per missed run (an interval stays on its own grid), and goes inactive when `max_runs` is reached. A retired owner's firing is logged (`schedule_target_unavailable`) and dropped. A firing that throws is logged (`reminder_fire_failed`) and does not stop the others. A cadence's notice names the run (`Your reminder "x-replies" fired for its Tue Dec 1 1:30 PM run.`), so one note serves every time it holds; a one-shot's notice carries its note.

**Clock**: local times are the box's zone (`TZ`, required at startup). A set time keeps its wall time across daylight saving (a time skipped in spring runs an hour later; a doubled time in autumn runs at its first occurrence); an interval keeps elapsed time.

**What usage earned** (from the 2026-12-01 study of 47 routines and reminders and their last week of runs): several times per cadence (three agents kept one procedure in three rows at three times; folded into one reminder each), weekdays (weekly checks), intervals with a run limit (agents set chains of one-shot retries 20 to 40 minutes apart while a helper or mailbox was busy), job continue/fresh (one-shots continue their job; cadences open fresh jobs), title handles and prefix cancel (families such as `x-post-*`, ended four at a time), snooze. Not earned, so not offered: `until`, interval windows, days of the month, jitter (the 7 PM collisions are fixed by giving each check its own minute).

## The agent tool: `remind_me`

One tool, `action` = `set` (default) | `snooze` | `list` | `cancel`.

| field | |
| --- | --- |
| `note` | needed for a new reminder; replaces the note on a change |
| `in` | delay: `"10m"`, `"2h"`, `"1h30m"`, `"1d"`, `"1w"` or minutes |
| `at` | `"18:00"` (next such local time), `"2026-12-02T08:00"` (local), or ISO 8601 with offset |
| `every` | `{at: "08:00" \| ["09:20", "13:10", "19:40"], days: "weekdays" \| "weekends" \| [mon..sun], interval: "20m", max_runs: 3}` (at or interval, not both) |
| `title` | handle; same title changes it, revives a cancelled cadence |
| `id` | target an existing reminder |
| `job` | `continue` \| `fresh`; default continue for a one-shot set inside a job, fresh otherwise |
| `title_prefix` | cancel a family |
| `agent_id`, `include_ended` | list |

Examples: `{in: "10m", note}` · `{at: "18:00", note}` · `{title: "Email triage", every: {days: "weekdays", at: "08:00"}, note}` · `{title: "reddit-sprint", every: {at: ["09:20", "13:10", "19:40"]}, note}` · `{title: "Code mail", every: {interval: "20m", max_runs: 3}, job: "continue", note}` · `{action: "snooze", title: "Email triage", in: "30m"}` · `{action: "cancel", title_prefix: "x-post-"}` · `{action: "list"}`.

Set returns `{id, title, cadence, next_run: "Wed Dec 2 8:00 AM (in 15h 20m)", next_run_at: "2026-12-02T08:00:00-05:00", job, changed}`. Errors say what to write instead.

Refusals carry a stable `code` in the tool_result log row (`invalid_request`, `invalid_when`, `invalid_cadence`, `missing_when`, `missing_note`, `time_passed`, `too_far`, `no_job`, `reminder_not_found`, `title_taken`) and a message that names the right call.

## HTTP API (for Thaali and Khisso)

`GET /agents/:id/reminders` → `{ reminders: Reminder[] }`, next run first, active and ended:

```ts
type Reminder = {
  id: string;
  agent_id: string;
  title: string | null;
  note: string;
  next_run_at: string;            // ISO
  recurrence: null | {            // null = one-shot
    kind: "daily" | "weekly" | "interval";
    at_local: string[] | null;    // "HH:MM" set times, box zone, sorted; null for an interval
    days: ("mon"|"tue"|"wed"|"thu"|"fri"|"sat"|"sun")[] | null;  // null = every day
    every_minutes: number | null; // interval length; null for set times
    max_runs: number | null;      // null = runs on
  };
  runs: number;
  job_id: string | null;          // the job each firing continues; null = fresh job each run
  last_run_at: string | null;
  last_job_id: string | null;
  active: boolean;
  created_at: string;
};
```

`DELETE /reminders/:id` → `{ cancelled: true, reminder_id }` (deletes, as Ankur; any kind); `404 not_found`.

SSE `schedules_changed {at}` fires when a reminder is set, changed, snoozed, cancelled or fired (unchanged).

**Wake origin (unchanged)**: a firing's wake is `reason: {kind: "schedule", ref: <reminder id>}`. Ids of migrated routines and reminders are kept, so old wakes still resolve, except the six routines folded into a multi-time reminder (reddit-sprint-1310/1940, x-replies-1330/2030, Application sweep afternoon/evening): their past wakes name an id that no longer exists, and clients show them as a plain reminder. Clients name it "Reminder" (recurrence null) or by its title.

### Temporary compatibility surface (the one place it is listed)

Remove all of it in one change when Thaali and Khisso read `GET /agents/:id/reminders` and both have shipped; until then it must stay.

- `GET /agents/:id/routines` → `{ routines, reminders }` in the pre-unification shapes: recurring rows as `{id, agent_id, title (note's first line when untitled), procedure: note, at (the single time, else the next run's local HH:MM), days, next_run_at, last_run_at, last_job_id, active, created_at}`; one-shots as `{id, agent_id, job_id, note, run_at: next_run_at}` (`src/routers/schedules.ts`, `toRoutineRecord` and `toLegacyReminderRecord` in `src/serialize.ts`, `RoutineRecord` and `LegacyReminderRecord` in `src/types/domain.ts`).
- `DELETE /routines/:id` → `{ cancelled: true, routine_id }`, same id space as `/reminders/:id`.
- The teaching errors for `set_routine`, `end_routine`, `list_routines` (`RETIRED_TOOLS`, `src/runtime/tools.ts`): remove one release after 2026-12-01.

## History

On 2026-12-01 the `routines` and `reminders` tables were unified into this one: migration 0035 added it beside them, a one-off (`src/db/unify-reminders.ts`, deleted after use, in git history at 1944830) copied every row with its id, next and last run, last job and created time, checked row by row against the backup in the workspace (`planner-ui-2026-11-15/reminders-backup-2026-12-01/`), then the three groups of routines that repeated one procedure at three times were folded into one multi-time reminder each (47 rows to 41; every agent's fire instants over the next 21 days checked identical), and migration 0036 dropped the legacy tables, removed the unused recurrence keys, renamed `jobs.routine_id` to `reminder_id` and folded activity kind `routine` into `reminder`. The scheduled-message conversion (`convert-schedules.ts`) went with them.
