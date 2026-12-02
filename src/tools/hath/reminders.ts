/**
 * The reminder tools: `set_reminder` sets a reminder, once or on a cadence, and changes one by its
 * title; `list_reminders` reads an agent's reminders; `cancel_reminder` ends one by id or title,
 * or a family by title prefix.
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

const everyInput = z
  .object({
    at: z.union([z.string(), z.array(z.string()).min(1, "every.at needs at least one time")]).optional(),
    days: z.union([z.string(), z.array(z.string()).min(1, "every.days needs at least one day; leave it out for every day")]).optional(),
    interval: z.union([z.string(), z.number()]).optional(),
    max_runs: z.number().int().min(1, "every.max_runs is at least 1").optional(),
  })
  .strict();

const setInput = z
  .object({
    note: z.string().trim().min(1, "note is empty: write what to do when it comes back").optional(),
    in: z.union([z.string(), z.number()]).optional(),
    at: z.string().optional(),
    every: everyInput.optional(),
    title: z.string().trim().min(1, "title is empty: leave it out or name the reminder").max(120, "title is at most 120 characters").optional(),
    job: z.enum(["continue", "fresh"]).optional(),
  })
  .strict();

type SetInput = z.infer<typeof setInput>;

/** refused runs a reminder tool's body, turning its refusals into tool errors with their code in the log row. */
async function refused(body: () => Promise<ToolExecResult>): Promise<ToolExecResult> {
  try {
    return await body();
  } catch (err) {
    if (err instanceof ReminderError) {
      return { ...fail(err.message), audit: { code: err.code } };
    }
    throw err;
  }
}

/** recurrenceOf reads `every` as a stored recurrence, or throws a ReminderError that says what to write. */
export function recurrenceOf(every: NonNullable<SetInput["every"]>): Recurrence {
  const parsedDays = every.days === undefined ? null : parseDays(every.days);
  const days = parsedDays?.length === 7 ? null : parsedDays;
  const max_runs = every.max_runs ?? null;
  if (every.interval !== undefined) {
    if (every.at !== undefined) {
      throw new ReminderError("invalid_cadence", 'every.at and every.interval do not mix: set times use at ("08:00" or ["09:20", "13:10"]); elapsed time uses interval ("2h")');
    }
    const minutes = parseDuration(every.interval, "every.interval");
    if (minutes < MIN_INTERVAL_MINUTES) {
      throw new ReminderError("invalid_cadence", `every.interval is at least ${MIN_INTERVAL_MINUTES} minutes`);
    }
    return { times: null, days, every_minutes: minutes, max_runs };
  }
  if (every.at === undefined) {
    throw new ReminderError("invalid_cadence", 'every needs at (local times of day, "08:00" or ["09:20", "13:10"]) or interval ("2h"); for example {"days": "weekdays", "at": "08:00"}');
  }
  const times = [...new Set((typeof every.at === "string" ? [every.at] : every.at).map((time) => parseTimeOfDay(time, "every.at")))].sort();
  return { times, days, every_minutes: null, max_runs };
}

/** describe is a reminder as set_reminder returns it: what it is, when it runs next, which job it wakes. */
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

/** saveReminder sets one of the caller's reminders, or changes the one its title names. */
async function saveReminder(ctx: ToolContext, agentId: string, parsed: SetInput): Promise<ToolExecResult> {
  const now = new Date();
  if (parsed.in !== undefined && parsed.at !== undefined) {
    throw new ReminderError("invalid_request", 'give in or at, not both: in is a delay ("10m"), at a time ("18:00")');
  }
  const [existing] =
    parsed.title === undefined ? [] : await ctx.db.select().from(reminders).where(and(eq(reminders.agentId, agentId), eq(reminders.title, parsed.title)));

  const start =
    parsed.in !== undefined ? new Date(now.getTime() + parseDuration(parsed.in, "in") * 60_000) : parsed.at !== undefined ? resolveAt(parsed.at, now) : null;
  if (start !== null && start.getTime() <= now.getTime()) {
    throw new ReminderError("time_passed", `at "${parsed.at}" has already passed; it is now ${localTime(now)} (${localIso(now)})`);
  }
  if (start !== null && start.getTime() - now.getTime() > MAX_AHEAD_MS) {
    throw new ReminderError("too_far", "that is more than a year away; set a nearer reminder and set the next one when it fires");
  }

  const recurrence = parsed.every !== undefined ? recurrenceOf(parsed.every) : (existing?.recurrence ?? null);
  const revived = existing !== undefined && !existing.active;
  let next: Date;
  if (recurrence === null) {
    const once = start ?? (existing !== undefined && !revived ? existing.nextRunAt : null);
    if (once === null) {
      throw new ReminderError("missing_when", 'say when: in ("10m", "2h", "1d"), at ("18:00", "2026-12-02T08:00") or every ({"days": "weekdays", "at": "08:00"})');
    }
    next = once;
  } else if (start !== null) {
    next = parsed.every === undefined || recurrence.times === null ? start : nextRunAfter(recurrence, new Date(start.getTime() - 1), start);
  } else if (parsed.every === undefined && existing !== undefined && !revived) {
    next = existing.nextRunAt;
  } else {
    next = nextRunAfter(recurrence, now, now);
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
  const title = parsed.title ?? null;
  if (existing === undefined) {
    const [twin] = await ctx.db
      .select()
      .from(reminders)
      .where(and(eq(reminders.agentId, agentId), eq(reminders.active, true), eq(reminders.note, note)));
    if (twin !== undefined) {
      throw new ReminderError(
        "duplicate",
        `you already have this note as ${twin.title === null ? `reminder ${twin.id}` : `"${twin.title}"`} (${cadenceLabel(twin.recurrence, twin.runs)}); give its title to change it (every.at takes several times), or cancel_reminder it first`,
      );
    }
  }

  let row: ReminderRow | undefined;
  try {
    if (existing === undefined) {
      [row] = await ctx.db.insert(reminders).values({ id: randomUUID(), agentId, title, note, recurrence, jobId, nextRunAt: next, active: true }).returning();
    } else {
      [row] = await ctx.db
        .update(reminders)
        .set({ note, recurrence, jobId, nextRunAt: next, active: true, ...(parsed.every !== undefined || revived ? { runs: 0 } : {}) })
        .where(eq(reminders.id, existing.id))
        .returning();
    }
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new ReminderError("title_taken", `you already have a reminder titled "${parsed.title}"; give the same title to change it`);
    }
    throw err;
  }
  if (row === undefined) {
    throw new Error("reminder write returned no row");
  }
  await recordActivity(ctx.db, {
    agentId,
    jobId: ctx.jobId,
    kind: "reminder",
    subject: row.title ?? clip(row.note, SUBJECT_CHARS),
    digest: `${existing === undefined ? "set" : "changed"}: ${cadenceLabel(row.recurrence, row.runs)}, next ${localTime(row.nextRunAt)}`,
  });
  ctx.events.emit({ type: "schedules_changed", at: new Date().toISOString() });
  return ok({ ...(await describe(ctx, row, now)), changed: existing !== undefined });
}

const WEEKDAY_LIST = WEEKDAYS.join(", ");

/** Set a reminder of the caller's own, once or on a cadence, or change the one its title names. */
export const setReminder = defineTool({
  name: "set_reminder",
  description: [
    "Wake yourself later, once (in 10 minutes, at 6 PM, Friday at 9) or on a cadence (every weekday at 8, at three set times a day, every 20 minutes for three runs). When it fires you wake with the note you left, written for yourself: what to read, what to do, what done looks like.",
    "When: in (a delay) or at (a time) for once; every for a cadence. Local times are the box's zone and keep their wall time across daylight saving. A run missed while the box was down fires once.",
    "Job: a one-shot set inside a job continues that job when it fires (a stopped job's reminder is dropped); a cadence, or a one-shot set outside any job, opens a fresh job of your own each run, and the previous run's job closes. job overrides either.",
    "title is your handle, unique among yours: the same title changes that reminder (only what you give changes, so in or at alone moves its next run) or sets a cancelled one again. Title anything recurring or that you may move.",
    "One duty at several times a day is one reminder with several times. Space follow-ups with in (20m, 40m, 60m) or every {interval, max_runs}. Give a cadence its own minute rather than one other agents' checks share (7:00 PM). When a run finds nothing new, say so in a line and end.",
    'Examples: {"in": "10m", "note": …}; later again, right after one fired: {"in": "5m", "note": …}; {"at": "18:00", "note": …}; {"title": "Email triage", "every": {"days": "weekdays", "at": "08:00"}, "note": …}; {"title": "Reddit sprint", "every": {"at": ["09:20", "13:10", "19:40"]}, "note": …}; {"title": "Verification mail", "every": {"interval": "20m", "max_runs": 3}, "job": "continue", "note": …}; move a run: {"title": "Email triage", "in": "30m"}.',
    "Returns { id, title, cadence, next_run (local words), next_run_at (ISO), job, changed }. list_reminders shows yours; cancel_reminder ends one.",
  ].join(" "),
  input: setInput,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      note: { type: "string", description: "What to do when it fires, written for yourself. Needed for a new reminder; with a title you already have, replaces its note" },
      in: { type: ["string", "number"], description: 'A delay from now: "10m", "2h", "1h30m", "1d", "1w", or minutes. Once; with every, when the first run may start' },
      at: {
        type: "string",
        description: 'A time: "18:00" (the next time the local clock shows it), "2026-12-02T08:00" (local), or ISO 8601 with offset. Once; with every, when the first run may start',
      },
      every: {
        type: "object",
        additionalProperties: false,
        description: "A cadence: at (set times) or interval (elapsed time), not both",
        properties: {
          at: { type: ["string", "array"], items: { type: "string" }, description: 'Local time(s) of day, 24-hour: "08:00" or ["09:20", "13:10", "19:40"]' },
          days: { type: ["string", "array"], items: { type: "string", enum: [...WEEKDAYS] }, description: `"weekdays", "weekends", or a list of ${WEEKDAY_LIST}; leave out for every day` },
          interval: { type: ["string", "number"], description: `Time between runs: "30m", "2h", "3d" (at least ${MIN_INTERVAL_MINUTES} minutes), from the first run` },
          max_runs: { type: "integer", minimum: 1, description: "Stop after this many runs" },
        },
      },
      title: { type: "string", description: "Your handle for it, unique among yours; the same title changes that reminder" },
      job: {
        type: "string",
        enum: ["continue", "fresh"],
        description: "continue: each firing comes back in the job you are in now. fresh: each firing opens a new job of your own. Default: continue for a one-shot set in a job, fresh otherwise",
      },
    },
  },
  async handler(ctx, parsed) {
    if (ctx.callerId === null) {
      return failWithoutAgentIdentity();
    }
    const agentId = ctx.callerId;
    return refused(() => saveReminder(ctx, agentId, parsed));
  },
});

/** List an agent's reminders: the caller's own unless another is named. */
export const listReminders = defineTool({
  name: "list_reminders",
  description:
    "List the reminders of an agent, soonest first: id, title, note, cadence (once, or how it repeats), next run, the job it continues or fresh, runs so far and the last run. Yours by default; pass agent_id to read another agent's (each agent sets and cancels its own). include_ended adds cadences that ended or were cancelled. Returns { agent_id, now, reminders }.",
  input: z.object({ agent_id: agentIdSchema.optional(), include_ended: z.boolean().optional() }).strict(),
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      agent_id: { type: "string", description: "Whose reminders; leave out for your own" },
      include_ended: { type: "boolean", description: "Also list ended or cancelled cadences" },
    },
  },
  async handler(ctx, parsed) {
    if (ctx.callerId === null) {
      return failWithoutAgentIdentity();
    }
    const agentId = parsed.agent_id ?? ctx.callerId;
    await requireAgent(ctx.db, agentId);
    const now = new Date();
    const rows = await ctx.db
      .select()
      .from(reminders)
      .where(parsed.include_ended === true ? eq(reminders.agentId, agentId) : and(eq(reminders.agentId, agentId), eq(reminders.active, true)))
      .orderBy(asc(reminders.nextRunAt));
    const listed = await Promise.all(
      rows.map(async (row) => ({ ...(await describe(ctx, row, now)), note: row.note, runs: row.runs, last_run: row.lastRunAt === null ? null : localTime(row.lastRunAt) })),
    );
    return ok({ agent_id: agentId, now: localTime(now), reminders: listed });
  },
});

const cancelInput = z
  .object({
    id: z.string().uuid("id is a reminder id from set_reminder or list_reminders").optional(),
    title: z.string().trim().min(1).optional(),
    title_prefix: z.string().trim().min(2, "title_prefix needs at least two characters").optional(),
  })
  .strict();

/**
 * cancelReminders ends the caller's active reminders picked by one id, title or title prefix: a
 * one-shot is deleted, a cadence goes inactive (set_reminder with its title sets it again).
 */
async function cancelReminders(ctx: ToolContext, agentId: string, parsed: z.infer<typeof cancelInput>): Promise<ToolExecResult> {
  const given = [parsed.id, parsed.title, parsed.title_prefix].filter((value) => value !== undefined).length;
  if (given !== 1) {
    throw new ReminderError("invalid_request", "give exactly one of id, title or title_prefix");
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
    throw new ReminderError("reminder_not_found", `you have no active reminder with that ${parsed.id !== undefined ? "id" : parsed.title !== undefined ? "title" : "title prefix"}; list_reminders shows yours`);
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

/** Cancel one or more of the caller's own reminders. */
export const cancelReminder = defineTool({
  name: "cancel_reminder",
  description:
    'Cancel your own reminders: by id, by title, or every one whose title starts with title_prefix (a family such as "x-post-"). Give exactly one. A one-shot is gone; a cadence stops, and set_reminder with its title sets it again. Returns { cancelled: [{ id, title, cadence }] }.',
  input: cancelInput,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      id: { type: "string", description: "The reminder's id, from set_reminder or list_reminders" },
      title: { type: "string", description: "The reminder's title" },
      title_prefix: { type: "string", description: "Cancel every one of yours whose title starts with this" },
    },
  },
  async handler(ctx, parsed) {
    if (ctx.callerId === null) {
      return failWithoutAgentIdentity();
    }
    const agentId = ctx.callerId;
    return refused(() => cancelReminders(ctx, agentId, parsed));
  },
});
