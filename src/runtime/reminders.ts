/**
 * Reminders: an agent's own later wakes, one-shot or recurring, in one table. This module is the
 * clock math (when a reminder runs next, in the box's zone), the parsing of what the agent writes
 * (`in`, `at`, `every`), the cadence as the agent reads it, and the block a fresh-job firing shows.
 * The tools are in tools/hath/reminders.ts and the firing is the scheduler's.
 *
 * Wall-clock times are the box's zone (the process `TZ`): each candidate is built from local date
 * parts, so a daylight-saving change keeps the wall time. A time that does not exist on a
 * spring-forward day runs at the same wall time an hour later; one that occurs twice on a
 * fall-back day runs at its first occurrence.
 */

import { format, formatISO } from "date-fns";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agentActivity, jobs, type ReminderRow } from "../db/schema.js";
import { WEEKDAYS, type Recurrence, type RecurrenceKind, type ReminderErrorCode, type Weekday } from "../types/domain.js";
import { localTime } from "./activity.js";

const WEEKDAY_OF_INDEX: readonly Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const WEEKDAY_NAME: Record<Weekday, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

/** The shortest interval a recurring reminder may have. */
export const MIN_INTERVAL_MINUTES = 5;

/** How far ahead one reminder may be set: a year. */
export const MAX_AHEAD_MS = 366 * 24 * 3_600_000;

/** A remind_me call that cannot be done: `code` is stable for logs, the message teaches the right call. */
export class ReminderError extends Error {
  constructor(
    readonly code: ReminderErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const UNIT_MINUTES: Record<string, number> = {
  m: 1, min: 1, mins: 1, minute: 1, minutes: 1,
  h: 60, hr: 60, hrs: 60, hour: 60, hours: 60,
  d: 1440, day: 1440, days: 1440,
  w: 10080, wk: 10080, week: 10080, weeks: 10080,
};

/**
 * parseDuration reads `10m`, `2h`, `1h30m`, `1d`, `2 weeks` or a number of minutes as whole
 * minutes. `field` names the parameter in the error.
 */
export function parseDuration(value: string | number, field: string): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) {
      throw new ReminderError("invalid_when", `${field} must be a positive number of minutes or a duration like "10m", "2h", "1h30m", "1d"`);
    }
    return Math.round(value);
  }
  const text = value.toLowerCase().replace(/\s+/g, "");
  if (/^\d+(\.\d+)?$/.test(text)) {
    return parseDuration(Number(text), field);
  }
  if (!/^(\d+(\.\d+)?[a-z]+)+$/.test(text)) {
    throw new ReminderError("invalid_when", `${field} "${value}" is not a duration: write "10m", "2h", "1h30m", "1d", "1w" or a number of minutes`);
  }
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)([a-z]+)/g)];
  let minutes = 0;
  for (const [, amount, unit] of parts) {
    const per = UNIT_MINUTES[unit!];
    if (per === undefined) {
      throw new ReminderError("invalid_when", `${field} "${value}" has an unknown unit "${unit}": use m, h, d or w`);
    }
    minutes += Number(amount) * per;
  }
  if (minutes < 1) {
    throw new ReminderError("invalid_when", `${field} must be at least one minute`);
  }
  return Math.round(minutes);
}

/** parseTimeOfDay reads `8:00` or `08:00` (24-hour) as `HH:MM`. */
export function parseTimeOfDay(value: string, field: string): string {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (match === null) {
    throw new ReminderError("invalid_when", `${field} "${value}" is not a time of day: write 24-hour "HH:MM", such as "08:00" or "18:30"`);
  }
  return `${match[1]!.padStart(2, "0")}:${match[2]}`;
}

function atTime(day: Date, time: string): Date {
  const [hours, minutes] = time.split(":").map(Number) as [number, number];
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes, 0, 0);
}

/**
 * resolveAt reads an absolute `at`: `HH:MM` is the next time the box's clock shows it (today, or
 * tomorrow when it has passed), `YYYY-MM-DDTHH:MM` is that local time, and an ISO 8601 time with
 * an offset or `Z` is that instant.
 */
export function resolveAt(value: string, now: Date, field = "at"): Date {
  const text = value.trim();
  if (/^\d{1,2}:\d{2}$/.test(text)) {
    const time = parseTimeOfDay(text, field);
    const today = atTime(now, time);
    return today.getTime() > now.getTime() ? today : atTime(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1), time);
  }
  const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (local !== null) {
    const [, y, mo, d, h, mi, s] = local;
    const at = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0), 0);
    if (at.getMonth() !== Number(mo) - 1 || at.getDate() !== Number(d)) {
      throw new ReminderError("invalid_when", `${field} "${value}" is not a real date`);
    }
    return at;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const at = new Date(text);
    if (!Number.isNaN(at.getTime())) {
      return at;
    }
  }
  throw new ReminderError("invalid_when",
    `${field} "${value}" is not a time: write "HH:MM" for the next such local time ("18:00"), a local date and time ("2026-12-02T08:00"), or ISO 8601 with an offset ("2026-12-02T08:00:00-05:00"); for a delay use in ("10m")`,
  );
}

/** The days a recurrence names, `weekdays` and `weekends` included. */
export function parseDays(value: readonly string[] | string, field = "every.days"): Weekday[] {
  if (value === "weekdays") {
    return ["mon", "tue", "wed", "thu", "fri"];
  }
  if (value === "weekends") {
    return ["sat", "sun"];
  }
  if (value === "daily" || value === "every day") {
    return [...WEEKDAYS];
  }
  const list = typeof value === "string" ? [value] : value;
  const days: Weekday[] = [];
  for (const raw of list) {
    const day = raw.trim().toLowerCase().slice(0, 3) as Weekday;
    if (!(WEEKDAYS as readonly string[]).includes(day)) {
      throw new ReminderError("invalid_cadence", `${field} has "${raw}": use "weekdays", "weekends", or a list of mon, tue, wed, thu, fri, sat, sun`);
    }
    if (!days.includes(day)) {
      days.push(day);
    }
  }
  if (days.length === 0) {
    throw new ReminderError("invalid_cadence", `${field} is empty: leave it out for every day`);
  }
  return WEEKDAYS.filter((day) => days.includes(day));
}

/** expandWindow is every `HH:MM` from `from` to `to` (inclusive) in steps of `everyMinutes`. */
export function expandWindow(from: string, to: string, everyMinutes: number): string[] {
  const minutesOf = (time: string) => {
    const [h, m] = time.split(":").map(Number) as [number, number];
    return h * 60 + m;
  };
  const start = minutesOf(from);
  const end = minutesOf(to);
  if (end <= start) {
    throw new ReminderError("invalid_cadence", `every.between must run forward within one day: from "${from}" is not before to "${to}"`);
  }
  const times: string[] = [];
  for (let at = start; at <= end; at += everyMinutes) {
    times.push(`${String(Math.floor(at / 60)).padStart(2, "0")}:${String(at % 60).padStart(2, "0")}`);
  }
  return times;
}

function lastDayOfMonth(day: Date): number {
  return new Date(day.getFullYear(), day.getMonth() + 1, 0).getDate();
}

function dayAllowed(recurrence: Recurrence, day: Date): boolean {
  if (recurrence.days !== null && !recurrence.days.includes(WEEKDAY_OF_INDEX[day.getDay()]!)) {
    return false;
  }
  if (recurrence.month_days !== null) {
    const date = day.getDate();
    const last = lastDayOfMonth(day);
    return recurrence.month_days.some((wanted) => wanted === date || (date === last && wanted > last));
  }
  return true;
}

/** The kind of a recurrence, as the API and the agent read it. */
export function recurrenceKind(recurrence: Recurrence): RecurrenceKind {
  if (recurrence.every_minutes !== null) {
    return "interval";
  }
  if (recurrence.month_days !== null) {
    return "monthly";
  }
  return recurrence.days === null ? "daily" : "weekly";
}

/**
 * nextRunAfter is the first run of `recurrence` strictly after `after`, or null when `until` ends
 * it first. A plain interval counts from `anchor` (the run that just came due) in whole steps, so a
 * run missed while hath was down fires once and the next lands on the interval's own grid; every
 * other recurrence is the first listed local time on an allowed day.
 */
export function nextRunAfter(recurrence: Recurrence, after: Date, anchor: Date): Date | null {
  const shift = (recurrence.offset_minutes ?? 0) * 60_000;
  if (shift === 0) {
    return gridRunAfter(recurrence, after, anchor);
  }
  const base = gridRunAfter({ ...recurrence, until: null }, new Date(after.getTime() - shift), new Date(anchor.getTime() - shift));
  const at = base === null ? null : new Date(base.getTime() + shift);
  return at !== null && (recurrence.until === null || at.getTime() <= new Date(recurrence.until).getTime()) ? at : null;
}

/** gridRunAfter is nextRunAfter on the recurrence's own grid, before any spread. */
function gridRunAfter(recurrence: Recurrence, after: Date, anchor: Date): Date | null {
  const until = recurrence.until === null ? null : new Date(recurrence.until);
  const within = (at: Date) => (until === null || at.getTime() <= until.getTime() ? at : null);
  if (recurrence.times === null) {
    const step = (recurrence.every_minutes ?? 0) * 60_000;
    if (step <= 0) {
      throw new Error("an interval recurrence needs every_minutes");
    }
    let k = Math.max(1, Math.floor((after.getTime() - anchor.getTime()) / step) + 1);
    for (let tries = 0; tries < 200_000; tries += 1, k += 1) {
      const at = new Date(anchor.getTime() + k * step);
      if (until !== null && at.getTime() > until.getTime()) {
        return null;
      }
      if (at.getTime() > after.getTime() && dayAllowed(recurrence, at)) {
        return at;
      }
    }
    return null;
  }
  for (let offset = 0; offset <= 400; offset += 1) {
    const day = new Date(after.getFullYear(), after.getMonth(), after.getDate() + offset);
    if (!dayAllowed(recurrence, day)) {
      continue;
    }
    for (const time of recurrence.times) {
      const at = atTime(day, time);
      if (at.getTime() > after.getTime()) {
        return within(at);
      }
    }
  }
  return null;
}

function timeLabel(time: string): string {
  const [hours, minutes] = time.split(":").map(Number) as [number, number];
  return format(new Date(2000, 0, 1, hours, minutes), "h:mm a");
}

function durationLabel(minutes: number): string {
  const units: [number, string][] = [[10080, "w"], [1440, "d"], [60, "h"], [1, "m"]];
  let rest = minutes;
  const parts: string[] = [];
  for (const [size, unit] of units) {
    if (rest >= size) {
      parts.push(`${Math.floor(rest / size)}${unit}`);
      rest %= size;
    }
  }
  return parts.join(" ") || "0m";
}

function ordinal(n: number): string {
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${suffix}`;
}

function daysLabel(days: readonly Weekday[]): string {
  const key = days.join(",");
  if (key === "mon,tue,wed,thu,fri") {
    return "weekdays";
  }
  if (key === "sat,sun") {
    return "weekends";
  }
  if (days.length === 7) {
    return "daily";
  }
  return days.map((day) => WEEKDAY_NAME[day]).join(", ");
}

/**
 * cadenceLabel is a reminder's cadence as the agent reads it: `once`, `daily 7:00 AM`,
 * `weekdays 8:00 AM`, `Mon, Thu 9:00 AM, 1:30 PM`, `monthly on the 1st 9:00 AM`,
 * `every 2h 8:00 AM–10:00 PM`, `every 30m`, with ` until <time>` and ` · 3 of 6 runs` when set.
 */
export function cadenceLabel(recurrence: Recurrence | null, runs = 0): string {
  if (recurrence === null) {
    return "once";
  }
  const times = recurrence.times?.map(timeLabel).join(", ") ?? "";
  const on = recurrence.days === null ? "" : `${daysLabel(recurrence.days)} `;
  let label: string;
  switch (recurrenceKind(recurrence)) {
    case "interval":
      label = `every ${durationLabel(recurrence.every_minutes!)}${recurrence.between === null ? "" : ` ${timeLabel(recurrence.between.from)}–${timeLabel(recurrence.between.to)}`}${recurrence.days === null ? "" : ` on ${daysLabel(recurrence.days)}`}`;
      break;
    case "monthly":
      label = `monthly on the ${recurrence.month_days!.map(ordinal).join(", ")} ${times}`;
      break;
    default:
      label = recurrence.days === null ? `daily ${times}` : `${on}${times}`;
  }
  if (recurrence.until !== null) {
    label += ` until ${localTime(new Date(recurrence.until))}`;
  }
  if ((recurrence.offset_minutes ?? 0) > 0) {
    label += ` (+${recurrence.offset_minutes}m spread)`;
  }
  if (recurrence.max_runs !== null) {
    label += ` · ${runs} of ${recurrence.max_runs} runs`;
  }
  return label;
}

/** inWords is how far `at` is from `now`, as `in 2h 10m`. */
export function inWords(at: Date, now: Date): string {
  const minutes = Math.round((at.getTime() - now.getTime()) / 60_000);
  return minutes <= 0 ? "now" : `in ${durationLabel(minutes)}`;
}

/** The local ISO time of `at`, with the box's offset. */
export function localIso(at: Date): string {
  return formatISO(at);
}

/** The stored and sent counts of one job, from the activity record. */
async function runCounts(db: Db, agentId: string, jobId: string): Promise<{ stored: number; sent: number }> {
  const rows = await db.execute<{ kind: string; n: number }>(sql`
    select kind, count(*)::int as n from ${agentActivity}
    where agent_id = ${agentId} and job_id = ${jobId} and kind in ('store', 'send')
    group by kind
  `);
  return { stored: rows.find((row) => row.kind === "store")?.n ?? 0, sent: rows.find((row) => row.kind === "send")?.n ?? 0 };
}

/**
 * reminderBlock is the `[Reminder]` block of a fresh-job firing's wake: its title, that it is the
 * agent's own, its cadence, how its last run before `currentJobId` went (what it stored and
 * sent), and the note as the agent wrote it.
 */
export async function reminderBlock(db: Db, reminder: ReminderRow, currentJobId: string): Promise<string> {
  const [previous] = await db
    .select()
    .from(jobs)
    .where(and(eq(jobs.reminderId, reminder.id), ne(jobs.id, currentJobId)))
    .orderBy(desc(jobs.createdAt))
    .limit(1);
  const last =
    previous === undefined
      ? "first run"
      : await runCounts(db, reminder.agentId, previous.id).then(
          (counts) => `last run ${localTime(previous.createdAt)} (stored ${counts.stored}, sent ${counts.sent})`,
        );
  const name = reminder.title === null ? "[Reminder]" : `[Reminder "${reminder.title}"]`;
  return [`${name} yours · ${cadenceLabel(reminder.recurrence, reminder.runs)} · ${last}`, reminder.note].join("\n");
}
