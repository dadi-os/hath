# Reminders

A **reminder** is a note an agent leaves itself for later, one-shot or recurring. Agents set and change them with `set_reminder`, read them with `list_reminders` and end them with `cancel_reminder`; the apps read them with `GET /agents/:id/reminders`.

## Model

Table `reminders`:

| column | meaning |
| --- | --- |
| `id` uuid | the reminder |
| `agent_id` | the owner; only it sets, changes or cancels (Ankur may delete through the API) |
| `title` | optional: what the reminder is called, a short sentence-case title ("Weekly content batch"); not unique, and the agent addresses a reminder by `id` |
| `note` | what to do when it fires, written by the agent for itself |
| `recurrence` jsonb | null for a one-shot; else `{times, days, every_minutes, max_runs, until}`: set local times (several a day share one note) or an interval, optionally on some weekdays, optionally for a number of runs, optionally until an instant (ISO 8601; absent on rows set before `until` existed, which run on) |
| `runs` | how many times it has fired |
| `next_run_at`, `last_run_at`, `active`, `created_at` | the next and last run, whether it is set, when it was created |

**Firing** (scheduler tick, `[schedule].tick_seconds`): one query takes every active row with `next_run_at <= now` (index `reminders_next_run_at_idx`, partial on `active`), joined to its owner, in one transaction (`FOR UPDATE OF reminders`), at most once. A one-shot is deleted; a cadence moves to its first run strictly after now, so a box outage fires it once, not once per missed run (an interval stays on its own grid), and goes inactive when `max_runs` is reached or its next run would fall after `until` (a run at or before `until` still fires). A retired owner's firing is logged (`schedule_target_unavailable`) and dropped. A firing that throws is logged (`reminder_fire_failed`) and does not stop the others. Each firing is a message of kind `reminder` from the agent to itself: its text is the note, and `reminder_title` the title (also on the thread, see thread-api.md), which the agent reads as `[Reminder "<title>" · <time>]` (or `[Reminder · <time>]` untitled). It starts the agent's work, or joins its work in progress, like any other message; one note serves every time a cadence holds, and the label's time says which run it is.

**Clock**: local times are the box's zone (`TZ`, required at startup). A set time keeps its wall time across daylight saving (a time skipped in spring runs an hour later; a doubled time in autumn runs at its first occurrence); an interval keeps elapsed time.

**Why these options.** Agents keep one duty at several times a day (one note, several `times`), weekly checks (`days`), and short chains of retries while a helper or mailbox is busy (`interval` with `max_runs`). The id lets an agent change or cancel a duty; the title is only its name, for the agent's label and Ankur's apps. Checks that many agents run at one minute compete for helpers, so each duty gets its own minute rather than a random spread.

## The agent tools

`set_reminder` sets a reminder, a new one, or changes the one its `id` names (only what is given changes; `in` or `at` alone moves its next run; a cancelled cadence is set again). A call without `id` always makes a new reminder:

| field | |
| --- | --- |
| `note` | needed for a new reminder; replaces the note on a change |
| `in` | delay: `"10m"`, `"2h"`, `"1h30m"`, `"1d"`, `"1w"` or minutes |
| `at` | `"18:00"` (next such local time), `"2026-12-02T08:00"` (local), or ISO 8601 with offset |
| `every` | `{at: "08:00" \| ["09:20", "13:10", "19:40"], days: "weekdays" \| "weekends" \| [mon..sun], interval: "20m", max_runs: 3, until: "2026-12-20" \| "2026-12-20T18:00" \| ISO 8601 with offset}` (at or interval, not both; a local date `until` runs through the end of that day; it must be after now, within a year, and not before the first run) |
| `id` | the reminder to change, from `set_reminder` or `list_reminders`; absent makes a new one |
| `title` | what it is called: a short, proper sentence-case title, not a kebab-case or snake_case handle, no date unless the date is the point; need not be unique. A lowercase hyphen- or underscore-joined word run with no spaces (`x-replies`) is refused (`invalid_title`) |

Examples: `{in: "10m", note}` · `{at: "18:00", note}` · `{title: "Email triage", every: {days: "weekdays", at: "08:00"}, note}` · `{title: "Reddit sprint", every: {at: ["09:20", "13:10", "19:40"]}, note}` · `{title: "Code mail", every: {interval: "20m", max_runs: 3}, note}` · `{title: "Exam prep", every: {at: "19:00", until: "2026-12-20"}, note}` · `{id, in: "30m"}` (move its next run) · `{in: "5m", note}` right after a one-shot fired (it is gone once it fires). Returns `{id, title, cadence, next_run: "Wed Dec 2 8:00 AM (in 15h 20m)", next_run_at: "2026-12-02T08:00:00-05:00", changed}`. A new reminder whose note one of the agent's active reminders already has is refused (`duplicate`), naming it.

`list_reminders {agent_id?, include_ended?}` returns `{agent_id, now, reminders: [{id, title, note, cadence, next_run, next_run_at, runs, last_run}]}`, soonest first; another agent's are readable.

`cancel_reminder {id}` ends one of the caller's own (one call per reminder): a one-shot is deleted, a cadence goes inactive. Returns `{cancelled: [{id, title, cadence}]}`.

A refusal carries a stable `code` in the tool_result log row (`invalid_request`, `invalid_when`, `invalid_cadence`, `invalid_until`, `missing_when`, `missing_note`, `time_passed`, `too_far`, `reminder_not_found`, `invalid_title`, `duplicate`) and a message that names the right call; a parameter a tool does not take is refused by its strict schema.

## HTTP API

`GET /agents/:id/reminders` → `{ reminders: Reminder[] }`, next run first: every row the agent has, active and ended (an ended cadence, by `max_runs`, `until` or cancel, is returned with `active: false`; a one-shot is deleted when it fires or is cancelled, so it is never returned ended). Clients hide `active: false` ones as they choose:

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
    until: string | null;         // ISO 8601 instant in UTC ("2026-12-21T04:59:59.999Z"); the reminder ends (active=false) when its next run would pass it; null = runs on
  };
  runs: number;
  last_run_at: string | null;     // when a cadence last fired (a one-shot is deleted when it fires)
  active: boolean;
  created_at: string;
};
```

`DELETE /reminders/:id` → `{ cancelled: true, reminder_id }` (deletes, as Ankur; any kind); `404 not_found`.

SSE `schedules_changed {at}` fires when a reminder is set, changed, cancelled or fired.

A firing reaches clients as an SSE `message` with `kind: "reminder"`, from the agent to itself; a client shows the run it starts like any other run.
