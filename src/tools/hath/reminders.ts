/**
 * `remind_me`: the one tool an agent schedules with. `action` set (the default) sets or changes a
 * reminder, once or on a cadence; snooze moves the next run of one; list reads an agent's
 * reminders; cancel ends one, or a family by title prefix.
 */

import { randomUUID } from "node:crypto";
import { and, asc, eq, like } from "drizzle-orm";
import { z } from "zod";
import { agentIdSchema } from "../../agent-id.js";
import { reminders, type ReminderRow } from "../../db/schema.js";
import { clip, localTime, recordActivity } from "../../runtime/activity.js";
import { jobById } from "../../runtime/jobs.js";
import {
  cadenceLabel,
  expandWindow,
  inWords,
  localIso,
  MAX_AHEAD_MS,
  MIN_INTERVAL_MINUTES,
  nextRunAfter,
  parseDays,
  parseDuration,
  parseTimeOfDay,
  resolveAt,
  ReminderError,
} from "../../runtime/reminders.js";
import { WEEKDAYS, type Recurrence } from "../../types/domain.js";
import { defineTool } from "../types.js";
import { fail, failWithoutAgentIdentity, isUniqueViolation, ok, requireAgent, type ToolContext, type ToolExecResult } from "../shared.js";

const SUBJECT_CHARS = 60;

/** The widest spread `every.jitter` may ask for. */
const MAX_JITTER_MINUTES = 120;

const everyInput = z
  .object({
    at: z.union([z.string(), z.array(z.string()).min(1, "every.at needs at least one time")]).optional(),
    days: z.union([z.string(), z.array(z.string()).min(1, "every.days needs at least one day; leave it out for every day")]).optional(),
    month_days: z.array(z.number().int().min(1, "every.month_days are 1 to 31").max(31, "every.month_days are 1 to 31")).min(1).optional(),
    interval: z.union([z.string(), z.number()]).optional(),
    between: z.object({ from: z.string(), to: z.string() }).strict().optional(),
    until: z.string().optional(),
    max_runs: z.number().int().min(1, "every.max_runs is at least 1").optional(),
    jitter: z.union([z.string(), z.number()]).optional(),
  })
  .strict();

const input = z
  .object({
    action: z.enum(["set", "snooze", "list", "cancel"]).optional(),
    note: z.string().trim().min(1, "note is empty: write what to do when it comes back").optional(),
    in: z.union([z.string(), z.number()]).optional(),
    at: z.string().optional(),
    every: everyInput.optional(),
    title: z.string().trim().min(1, "title is empty: leave it out or name the reminder").max(120, "title is at most 120 characters").optional(),
    id: z.string().uuid("id is a reminder id from remind_me").optional(),
    job: z.enum(["continue", "fresh"]).optional(),
    title_prefix: z.string().trim().min(2, "title_prefix needs at least two characters").optional(),
    agent_id: agentIdSchema.optional(),
    include_ended: z.boolean().optional(),
  })
  .strict();

type Input = z.infer<typeof input>;

/** recurrenceOf reads `every` as a stored recurrence, or throws a ReminderError that says what to write. */
export function recurrenceOf(every: NonNullable<Input["every"]>, now: Date): Recurrence {
  const days = every.days === undefined ? null : parseDays(every.days);
  const until = every.until === undefined ? null : resolveAt(every.until, now, "every.until");
  if (until !== null && until.getTime() <= now.getTime()) {
    throw new ReminderError("invalid_cadence", `every.until "${every.until}" has already passed; it is now ${localTime(now)}`);
  }
  const jitter = every.jitter === undefined ? 0 : parseDuration(every.jitter, "every.jitter");
  if (jitter > MAX_JITTER_MINUTES) {
    throw new ReminderError("invalid_cadence", `every.jitter is at most ${MAX_JITTER_MINUTES / 60}h`);
  }
  const spread = jitter === 0 ? {} : { jitter_minutes: jitter, offset_minutes: Math.floor(Math.random() * (jitter + 1)) };
  const tail = { until: until === null ? null : until.toISOString(), max_runs: every.max_runs ?? null, ...spread };
  const allDays = days?.length === 7 ? null : days;
  if (every.interval !== undefined) {
    if (every.at !== undefined) {
      throw new ReminderError("invalid_cadence",
        'every.at and every.interval do not mix: for runs at set times use at ("08:00" or ["09:00", "13:00"]); for every 2 hours from 8 AM to 10 PM use interval "2h" with between {"from": "08:00", "to": "22:00"}',
      );
    }
    if (every.month_days !== undefined) {
      throw new ReminderError("invalid_cadence", "every.month_days goes with every.at, not every.interval");
    }
    const minutes = parseDuration(every.interval, "every.interval");
    if (minutes < MIN_INTERVAL_MINUTES) {
      throw new ReminderError("invalid_cadence", `every.interval is at least ${MIN_INTERVAL_MINUTES} minutes`);
    }
    if (every.between === undefined) {
      return { times: null, days: allDays, month_days: null, every_minutes: minutes, between: null, ...tail };
    }
    const between = { from: parseTimeOfDay(every.between.from, "every.between.from"), to: parseTimeOfDay(every.between.to, "every.between.to") };
    return { times: expandWindow(between.from, between.to, minutes), days: allDays, month_days: null, every_minutes: minutes, between, ...tail };
  }
  if (every.between !== undefined) {
    throw new ReminderError("invalid_cadence", 'every.between goes with every.interval: {"interval": "2h", "between": {"from": "08:00", "to": "22:00"}}');
  }
  if (every.at === undefined) {
    throw new ReminderError("invalid_cadence", 'every needs at (local times of day, "08:00" or ["09:20", "13:10"]) or interval ("2h"); for example {"days": "weekdays", "at": "08:00"}');
  }
  if (days !== null && every.month_days !== undefined) {
    throw new ReminderError("invalid_cadence", "every.days and every.month_days do not mix: name weekdays or days of the month, not both");
  }
  const times = [...new Set((typeof every.at === "string" ? [every.at] : every.at).map((time) => parseTimeOfDay(time, "every.at")))].sort();
  const monthDays = every.month_days === undefined ? null : [...new Set(every.month_days)].sort((a, b) => a - b);
  return { times, days: allDays, month_days: monthDays, every_minutes: null, between: null, ...tail };
}

/** describe is a reminder as remind_me returns it: what it is, when it runs next, which job it wakes. */
async function describe(ctx: ToolContext, row: ReminderRow, now: Date): Promise<Record<string, unknown>> {
  const job = row.jobId === null ? null : await jobById(ctx.db, row.jobId);
  return {
    id: row.id,
    title: row.title,
    cadence: cadenceLabel(row.recurrence, row.runs),
    next_run: row.active ? `${localTime(row.nextRunAt)} (${inWords(row.nextRunAt, now)})` : "ended",
    next_run_at: localIso(row.nextRunAt),
    job: job === null ? (row.recurrence === null ? "opens a fresh job" : "opens a fresh job each run") : `continues job #${job.openedSeq}`,
  };
}

/** Fields that only some actions take, named in the error when another action is given them. */
function refuseFields(parsed: Input, action: string, fields: (keyof Input)[]): void {
  const given = fields.filter((field) => parsed[field] !== undefined);
  if (given.length > 0) {
    throw new ReminderError("invalid_request", `action "${action}" does not take ${given.join(", ")}`);
  }
}

/** setReminder sets or changes one of the caller's reminders. */
async function setReminder(ctx: ToolContext, agentId: string, parsed: Input, action: "set" | "snooze", now: Date): Promise<ToolExecResult> {
  const snooze = action === "snooze";
  refuseFields(parsed, action, snooze ? ["every", "note", "job", "title_prefix", "agent_id", "include_ended"] : ["title_prefix", "agent_id", "include_ended"]);
  if (parsed.in !== undefined && parsed.at !== undefined) {
    throw new ReminderError("invalid_request", 'give in or at, not both: in is a delay ("10m"), at a time ("18:00")');
  }
  let existing: ReminderRow | undefined;
  if (parsed.id !== undefined) {
    [existing] = await ctx.db.select().from(reminders).where(and(eq(reminders.id, parsed.id), eq(reminders.agentId, agentId)));
    if (existing === undefined) {
      throw new ReminderError("reminder_not_found", `you have no reminder ${parsed.id}; {"action": "list"} shows yours and their ids`);
    }
    if (!snooze && parsed.title !== undefined && parsed.title !== existing.title) {
      const [clash] = await ctx.db.select({ id: reminders.id }).from(reminders).where(and(eq(reminders.agentId, agentId), eq(reminders.title, parsed.title)));
      if (clash !== undefined) {
        throw new ReminderError("title_taken", `you already have a reminder titled "${parsed.title}"; cancel it or pick another title`);
      }
    }
  } else if (parsed.title !== undefined) {
    [existing] = await ctx.db.select().from(reminders).where(and(eq(reminders.agentId, agentId), eq(reminders.title, parsed.title)));
  }
  if (snooze) {
    if (existing === undefined || !existing.active) {
      throw new ReminderError("reminder_not_found", `snooze needs one of your active reminders by id or title; {"action": "list"} shows them`);
    }
    if (parsed.in === undefined && parsed.at === undefined) {
      throw new ReminderError("missing_when", 'snooze needs in ("30m") or at ("18:00"): when its next run should be');
    }
  }

  const start =
    parsed.in !== undefined ? new Date(now.getTime() + parseDuration(parsed.in, "in") * 60_000) : parsed.at !== undefined ? resolveAt(parsed.at, now) : null;
  if (start !== null && start.getTime() <= now.getTime()) {
    throw new ReminderError("time_passed", `at "${parsed.at}" has already passed; it is now ${localTime(now)} (${localIso(now)})`);
  }
  if (start !== null && start.getTime() - now.getTime() > MAX_AHEAD_MS) {
    throw new ReminderError("too_far", "that is more than a year away; set a nearer reminder and set the next one when it fires");
  }

  const recurrence = parsed.every !== undefined ? recurrenceOf(parsed.every, now) : (existing?.recurrence ?? null);
  const revived = existing !== undefined && !existing.active;
  let next: Date | null;
  if (recurrence === null) {
    next = start ?? (existing !== undefined && !revived ? existing.nextRunAt : null);
    if (next === null) {
      throw new ReminderError("missing_when", 'say when: in ("10m", "2h", "1d"), at ("18:00", "2026-12-02T08:00") or every ({"days": "weekdays", "at": "08:00"})');
    }
  } else if (start !== null) {
    next = parsed.every === undefined || recurrence.times === null ? start : nextRunAfter(recurrence, new Date(start.getTime() - 1), start);
  } else if (parsed.every === undefined && existing !== undefined && !revived) {
    next = existing.nextRunAt;
  } else {
    next = nextRunAfter(recurrence, now, now);
  }
  if (next === null) {
    throw new ReminderError("invalid_cadence", `every.until ends it before its first run; it is now ${localTime(now)}`);
  }
  if (recurrence !== null && recurrence.until !== null && next.getTime() > new Date(recurrence.until).getTime()) {
    throw new ReminderError("invalid_cadence", `the first run, ${localTime(next)}, is after every.until`);
  }

  let jobId: string | null;
  if (parsed.job === "continue") {
    if (ctx.jobId === null) {
      throw new ReminderError("no_job", 'job "continue" needs a job, and you are in none; leave job out and it opens a fresh job');
    }
    jobId = ctx.jobId;
  } else if (parsed.job === "fresh") {
    jobId = null;
  } else if (existing !== undefined) {
    jobId = existing.jobId;
  } else {
    jobId = recurrence === null ? ctx.jobId : null;
  }

  const note = parsed.note ?? existing?.note;
  if (note === undefined) {
    throw new ReminderError("missing_note", "note is needed for a new reminder: write what to do when it comes back, for yourself");
  }
  const title = parsed.title ?? existing?.title ?? null;

  let row: ReminderRow | undefined;
  if (existing === undefined) {
    [row] = await ctx.db.insert(reminders).values({ id: randomUUID(), agentId, title, note, recurrence, jobId, nextRunAt: next, active: true }).returning();
  } else {
    [row] = await ctx.db
      .update(reminders)
      .set({ title, note, recurrence, jobId, nextRunAt: next, active: true, ...(parsed.every !== undefined || revived ? { runs: 0 } : {}) })
      .where(eq(reminders.id, existing.id))
      .returning();
  }
  if (row === undefined) {
    throw new Error("reminder write returned no row");
  }
  const cadence = cadenceLabel(row.recurrence, row.runs);
  await recordActivity(ctx.db, {
    agentId,
    jobId: ctx.jobId,
    kind: "reminder",
    subject: row.title ?? clip(row.note, SUBJECT_CHARS),
    digest: `${existing === undefined ? "set" : snooze ? "snoozed" : "changed"}: ${cadence}, next ${localTime(row.nextRunAt)}`,
  });
  ctx.events.emit({ type: "schedules_changed", at: new Date().toISOString() });
  return ok({ ...(await describe(ctx, row, now)), changed: existing !== undefined });
}

/** listReminders reads an agent's reminders, soonest first. */
async function listReminders(ctx: ToolContext, callerId: string, parsed: Input, now: Date): Promise<ToolExecResult> {
  refuseFields(parsed, "list", ["note", "in", "at", "every", "title", "id", "job", "title_prefix"]);
  const agentId = parsed.agent_id ?? callerId;
  await requireAgent(ctx.db, agentId);
  const rows = await ctx.db
    .select()
    .from(reminders)
    .where(parsed.include_ended === true ? eq(reminders.agentId, agentId) : and(eq(reminders.agentId, agentId), eq(reminders.active, true)))
    .orderBy(asc(reminders.nextRunAt));
  const listed = await Promise.all(
    rows.map(async (row) => ({ ...(await describe(ctx, row, now)), note: row.note, runs: row.runs, last_run: row.lastRunAt === null ? null : localTime(row.lastRunAt) })),
  );
  return ok({ agent_id: agentId, now: localTime(now), reminders: listed });
}

/**
 * cancelReminders ends the caller's active reminders picked by one id, title or title prefix: a
 * one-shot is deleted, a cadence goes inactive (set with its title starts it again).
 */
async function cancelReminders(ctx: ToolContext, agentId: string, parsed: Input): Promise<ToolExecResult> {
  refuseFields(parsed, "cancel", ["note", "in", "at", "every", "job", "agent_id", "include_ended"]);
  const given = [parsed.id, parsed.title, parsed.title_prefix].filter((value) => value !== undefined).length;
  if (given !== 1) {
    throw new ReminderError("invalid_request", "cancel takes exactly one of id, title or title_prefix");
  }
  const conditions = [eq(reminders.agentId, agentId), eq(reminders.active, true)];
  if (parsed.id !== undefined) {
    conditions.push(eq(reminders.id, parsed.id));
  }
  if (parsed.title !== undefined) {
    conditions.push(eq(reminders.title, parsed.title));
  }
  if (parsed.title_prefix !== undefined) {
    conditions.push(like(reminders.title, `${parsed.title_prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`));
  }
  const rows = await ctx.db.select().from(reminders).where(and(...conditions));
  if (rows.length === 0) {
    throw new ReminderError("reminder_not_found", `you have no active reminder with that ${parsed.id !== undefined ? "id" : parsed.title !== undefined ? "title" : "title prefix"}; {"action": "list"} shows yours`);
  }
  for (const row of rows) {
    if (row.recurrence === null) {
      await ctx.db.delete(reminders).where(eq(reminders.id, row.id));
    } else {
      await ctx.db.update(reminders).set({ active: false }).where(eq(reminders.id, row.id));
    }
    await recordActivity(ctx.db, { agentId, jobId: ctx.jobId, kind: "reminder", subject: row.title ?? clip(row.note, SUBJECT_CHARS), digest: "cancelled" });
  }
  ctx.events.emit({ type: "schedules_changed", at: new Date().toISOString() });
  return ok({ cancelled: rows.map((row) => ({ id: row.id, title: row.title, cadence: cadenceLabel(row.recurrence, row.runs) })) });
}

const WEEKDAY_LIST = WEEKDAYS.join(", ");

/** The one way an agent schedules a later wake of its own, lists them and cancels them. */
export const remindMe = defineTool({
  name: "remind_me",
  description: [
    "Wake yourself later: the one tool for every later step and standing duty, once (in 10 minutes, at 6 PM, Friday at 9) or on a cadence (every weekday at 8, three times a day, every 2 hours until 10 PM, the 1st of each month). When it fires you wake with the note you left, written for yourself: what to read, what to do, what done looks like.",
    "When: in (a delay) or at (a time) for once; every for a cadence. Local times are the box's zone and keep their wall time across daylight saving. A run missed while the box was down fires once.",
    "Job: a one-shot set inside a job continues that job when it fires (its requester and your earlier steps in front of you; a stopped job's reminder is dropped). A cadence, or a one-shot set outside any job, opens a fresh job with no requester each run, as your own duty, and the previous run's job closes. job overrides either.",
    "title is your handle: unique among yours; setting the same title changes that reminder (only what you give changes) or starts a cancelled one again. Title anything recurring or that you may move.",
    'action: "set" (default); "snooze" moves the next run of one by id or title to in or at, its cadence unchanged; "list" shows yours (or agent_id\'s) with ids; "cancel" ends one by id or title, or every one whose title starts with title_prefix.',
    "Spacing: space follow-ups with in (20m, 40m, 60m) or every {interval, max_runs}; give a cadence that others may share its minute (7:00 PM checks) every.jitter so runs do not collide.",
    'Examples: {"in": "10m", "note": …}; {"at": "18:00", "note": …}; {"title": "Email triage", "every": {"days": "weekdays", "at": "08:00"}, "note": …}; {"title": "Reddit sprint", "every": {"at": ["09:20", "13:10", "19:40"]}, "note": …}; {"title": "Queue check", "every": {"interval": "2h", "until": "22:00"}, "note": …}; {"title": "Verification mail", "every": {"interval": "20m", "max_runs": 3}, "job": "continue", "note": …}; {"action": "snooze", "title": "Email triage", "in": "30m"}; {"action": "cancel", "title_prefix": "x-post-"}.',
    "Returns { id, title, cadence, next_run (local words), next_run_at (ISO), job, changed }; list returns { reminders }; cancel returns { cancelled }.",
  ].join(" "),
  input,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["set", "snooze", "list", "cancel"], description: "set (default), snooze, list or cancel" },
      note: { type: "string", description: "What to do when it fires, written for yourself. Needed for a new reminder; on a change, replaces the note" },
      in: { type: ["string", "number"], description: 'A delay from now: "10m", "2h", "1h30m", "1d", "1w", or minutes. Once; with every, when the first run may start; with snooze, the next run' },
      at: {
        type: "string",
        description: 'A time: "18:00" (the next time the local clock shows it), "2026-12-02T08:00" (local), or ISO 8601 with offset. Once; with every, when the first run may start; with snooze, the next run',
      },
      every: {
        type: "object",
        additionalProperties: false,
        description: "A cadence: at (set times) or interval (elapsed time), not both",
        properties: {
          at: { type: ["string", "array"], items: { type: "string" }, description: 'Local time(s) of day, 24-hour: "08:00" or ["09:20", "13:10", "19:40"]' },
          days: { type: ["string", "array"], items: { type: "string", enum: [...WEEKDAYS] }, description: `"weekdays", "weekends", or a list of ${WEEKDAY_LIST}; leave out for every day` },
          month_days: { type: "array", items: { type: "integer", minimum: 1, maximum: 31 }, description: "Days of the month with at; 31 runs on a shorter month's last day" },
          interval: { type: ["string", "number"], description: `Time between runs: "30m", "2h", "3d" (at least ${MIN_INTERVAL_MINUTES} minutes), from the first run` },
          between: {
            type: "object",
            additionalProperties: false,
            required: ["from", "to"],
            properties: { from: { type: "string" }, to: { type: "string" } },
            description: 'With interval: run only from..to each day (local "HH:MM"), starting at from; quiet the rest',
          },
          until: { type: "string", description: 'No run after this: "22:00" (the next 10 PM), "2026-12-20T00:00" (local), or ISO 8601 with offset' },
          max_runs: { type: "integer", minimum: 1, description: "Stop after this many runs" },
          jitter: { type: ["string", "number"], description: `Spread up to this much ("10m", at most ${MAX_JITTER_MINUTES / 60}h): every run lands the same random few minutes after its time` },
        },
      },
      title: { type: "string", description: "Your handle for it, unique among yours; the same title changes it, and snooze and cancel take it" },
      id: { type: "string", description: "A reminder's id (from remind_me or list), to change, snooze or cancel it" },
      job: {
        type: "string",
        enum: ["continue", "fresh"],
        description: "continue: each firing comes back in the job you are in now. fresh: each firing opens a new job of your own. Default: continue for a one-shot set in a job, fresh otherwise",
      },
      title_prefix: { type: "string", description: "cancel: every one of yours whose title starts with this" },
      agent_id: { type: "string", description: "list: whose reminders; leave out for yours" },
      include_ended: { type: "boolean", description: "list: also show ended or cancelled cadences" },
    },
  },
  async handler(ctx, parsed) {
    if (ctx.callerId === null) {
      return failWithoutAgentIdentity();
    }
    const now = new Date();
    try {
      switch (parsed.action ?? "set") {
        case "list":
          return await listReminders(ctx, ctx.callerId, parsed, now);
        case "cancel":
          return await cancelReminders(ctx, ctx.callerId, parsed);
        case "snooze":
          return await setReminder(ctx, ctx.callerId, parsed, "snooze", now);
        case "set":
          return await setReminder(ctx, ctx.callerId, parsed, "set", now);
      }
    } catch (err) {
      if (err instanceof ReminderError) {
        return { ...fail(err.message), audit: { code: err.code } };
      }
      if (isUniqueViolation(err)) {
        return { ...fail(`you already have a reminder titled "${parsed.title}"; give the same title to change it`), audit: { code: "title_taken" } };
      }
      throw err;
    }
  },
});
