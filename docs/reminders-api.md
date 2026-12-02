# Reminders

A **reminder** is an agent's own later wake, one-shot or recurring. Agents set and change them with `set_reminder`, read them with `list_reminders` and end them with `cancel_reminder`; the apps read them with `GET /agents/:id/reminders`.

## Model

Table `reminders`:

| column | meaning |
| --- | --- |
| `id` uuid | the reminder; a firing's wake names it |
| `agent_id` | the owner; only it sets, changes or cancels (Ankur may delete through the API) |
| `title` | optional handle, unique per agent; the same title changes that reminder |
| `note` | what to do when it fires, written by the agent for itself |
| `recurrence` jsonb | null for a one-shot; else `{times, days, every_minutes, max_runs}`: set local times (several a day share one note) or an interval, optionally on some weekdays, optionally for a number of runs |
| `runs` | how many times it has fired |
| `job_id` | set: each firing continues that job (reopens a done or blocked job; a stopped job drops a one-shot and ends a cadence). null: each firing opens a fresh job with no requester (`jobs.reminder_id` names the reminder) and closes the previous run's (`last_job_id`) |
| `next_run_at`, `last_run_at`, `last_job_id`, `active`, `created_at` | the next and last run, the last run's job, whether it is set, when it was created |

**Firing** (scheduler tick, `[schedule].tick_seconds`): one query takes every active row with `next_run_at <= now` (index `reminders_next_run_at_idx`, partial on `active`), joined to its owner, in one transaction (`FOR UPDATE OF reminders`), at most once. A one-shot is deleted; a cadence moves to its first run strictly after now, so a box outage fires it once, not once per missed run (an interval stays on its own grid), and goes inactive when `max_runs` is reached. A retired owner's firing is logged (`schedule_target_unavailable`) and dropped. A firing that throws is logged (`reminder_fire_failed`) and does not stop the others. A cadence's notice names the run (`Your reminder "x-replies" fired for its Tue Dec 1 1:30 PM run.`), so one note serves every time it holds; a one-shot's notice carries its note.

**Clock**: local times are the box's zone (`TZ`, required at startup). A set time keeps its wall time across daylight saving (a time skipped in spring runs an hour later; a doubled time in autumn runs at its first occurrence); an interval keeps elapsed time.

**Why these options.** Agents keep one duty at several times a day (one note, several `times`), weekly checks (`days`), and short chains of retries while a helper or mailbox is busy (`interval` with `max_runs`). One-shots continue the job they were set in; standing duties open a fresh job each run. Titles let an agent change or cancel a duty, and a title prefix cancels a family (`x-post-`). Checks that many agents run at one minute compete for helpers, so each duty gets its own minute rather than a random spread.

## The agent tools

`set_reminder` sets a reminder, or changes the one its title names (only what is given changes; `in` or `at` alone moves its next run; a cancelled cadence is set again):

| field | |
| --- | --- |
| `note` | needed for a new reminder; replaces the note on a change |
| `in` | delay: `"10m"`, `"2h"`, `"1h30m"`, `"1d"`, `"1w"` or minutes |
| `at` | `"18:00"` (next such local time), `"2026-12-02T08:00"` (local), or ISO 8601 with offset |
| `every` | `{at: "08:00" \| ["09:20", "13:10", "19:40"], days: "weekdays" \| "weekends" \| [mon..sun], interval: "20m", max_runs: 3}` (at or interval, not both) |
| `title` | handle, unique per agent |
| `job` | `continue` \| `fresh`; default continue for a one-shot set inside a job, fresh otherwise |

Examples: `{in: "10m", note}` · `{at: "18:00", note}` · `{title: "Email triage", every: {days: "weekdays", at: "08:00"}, note}` · `{title: "reddit-sprint", every: {at: ["09:20", "13:10", "19:40"]}, note}` · `{title: "Code mail", every: {interval: "20m", max_runs: 3}, job: "continue", note}` · `{title: "Email triage", in: "30m"}` (move its next run) · `{in: "5m", note}` right after a one-shot fired (it is gone once it fires). Returns `{id, title, cadence, next_run: "Wed Dec 2 8:00 AM (in 15h 20m)", next_run_at: "2026-12-02T08:00:00-05:00", job, changed}`. A new reminder whose note one of the agent's active reminders already has is refused (`duplicate`), naming it.

`list_reminders {agent_id?, include_ended?}` returns `{agent_id, now, reminders: [{id, title, note, cadence, next_run, next_run_at, job, runs, last_run}]}`, soonest first; another agent's are readable.

`cancel_reminder {id | title | title_prefix}` (exactly one) ends the caller's own: a one-shot is deleted, a cadence goes inactive. Returns `{cancelled: [{id, title, cadence}]}`.

A refusal carries a stable `code` in the tool_result log row (`invalid_request`, `invalid_when`, `invalid_cadence`, `missing_when`, `missing_note`, `time_passed`, `too_far`, `no_job`, `reminder_not_found`, `title_taken`, `duplicate`) and a message that names the right call; a parameter a tool does not take is refused by its strict schema.

## HTTP API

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

SSE `schedules_changed {at}` fires when a reminder is set, changed, cancelled or fired.

A firing's wake is `reason: {kind: "schedule", ref: <reminder id>}`; clients name it by the reminder's title, or "Reminder" when it has none or no longer exists.
