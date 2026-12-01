import assert from "node:assert/strict";
import { test } from "node:test";
import { cadenceLabel, nextRunAfter, parseDays, parseDuration, parseTimeOfDay, recurrenceKind, resolveAt, ReminderError } from "../src/runtime/reminders.js";
import { recurrenceOf } from "../src/tools/hath/reminders.js";
import { toLegacyReminderRecord, toReminderRecord, toRoutineRecord } from "../src/serialize.js";
import type { ReminderRow } from "../src/db/schema.js";
import type { Recurrence } from "../src/types/domain.js";

// The box's zone in CI and on the box; the DST cases below are this zone's 2026 changes.
process.env.TZ = "America/New_York";

const rec = (over: Partial<Recurrence>): Recurrence => ({ times: null, days: null, every_minutes: null, max_runs: null, ...over });

test("a duration reads as minutes, and a bad one says what to write", () => {
  assert.equal(parseDuration("10m", "in"), 10);
  assert.equal(parseDuration("2h", "in"), 120);
  assert.equal(parseDuration("1h30m", "in"), 90);
  assert.equal(parseDuration("1 day", "in"), 1440);
  assert.equal(parseDuration("2 weeks", "in"), 20160);
  assert.equal(parseDuration(45, "in"), 45);
  assert.equal(parseDuration("45", "in"), 45);
  assert.throws(() => parseDuration("soon", "in"), /in "soon" is not a duration: write "10m"/);
  assert.throws(() => parseDuration("3 fortnights", "in"), /unknown unit "fortnights"/);
  assert.throws(() => parseDuration(0, "in"), /positive/);
});

test("a time of day is 24-hour HH:MM", () => {
  assert.equal(parseTimeOfDay("8:05", "every.at"), "08:05");
  assert.equal(parseTimeOfDay("18:30", "every.at"), "18:30");
  assert.throws(() => parseTimeOfDay("8am", "every.at"), /every.at "8am" is not a time of day: write 24-hour "HH:MM"/);
  assert.throws(() => parseTimeOfDay("24:00", "every.at"), ReminderError);
});

test("at is the next such local time, a local date-time, or an instant with an offset", () => {
  const now = new Date(2026, 11, 1, 16, 30);
  assert.deepEqual(resolveAt("18:00", now), new Date(2026, 11, 1, 18, 0));
  assert.deepEqual(resolveAt("08:00", now), new Date(2026, 11, 2, 8, 0), "a passed time is tomorrow");
  assert.deepEqual(resolveAt("2026-12-05T09:15", now), new Date(2026, 11, 5, 9, 15));
  assert.equal(resolveAt("2026-12-05T09:15:00-05:00", now).toISOString(), "2026-12-05T14:15:00.000Z");
  assert.equal(resolveAt("2026-12-05T14:15:00Z", now).toISOString(), "2026-12-05T14:15:00.000Z");
  assert.throws(() => resolveAt("tomorrow 9am", now), /is not a time: write "HH:MM"/);
  assert.throws(() => resolveAt("2026-02-30T09:00", now), /not a real date/);
});

test("days read weekdays, weekends and lists, in week order", () => {
  assert.deepEqual(parseDays("weekdays"), ["mon", "tue", "wed", "thu", "fri"]);
  assert.deepEqual(parseDays("weekends"), ["sat", "sun"]);
  assert.deepEqual(parseDays(["Friday", "mon"]), ["mon", "fri"]);
  assert.throws(() => parseDays(["someday"]), /every.days has "someday"/);
});

test("a daily or weekly recurrence runs at the first listed time after now, on an allowed day", () => {
  const friday8 = new Date(2026, 10, 13, 8, 0);
  assert.equal(friday8.getDay(), 5);
  assert.deepEqual(nextRunAfter(rec({ times: ["07:00"] }), friday8, friday8), new Date(2026, 10, 14, 7, 0));
  assert.deepEqual(nextRunAfter(rec({ times: ["08:00"] }), friday8, friday8), new Date(2026, 10, 14, 8, 0), "strictly after");
  assert.deepEqual(nextRunAfter(rec({ times: ["09:20", "13:10", "19:40"] }), new Date(2026, 10, 13, 13, 10), friday8), new Date(2026, 10, 13, 19, 40));
  assert.deepEqual(nextRunAfter(rec({ times: ["13:00"], days: ["sun"] }), friday8, friday8), new Date(2026, 10, 15, 13, 0));
  assert.deepEqual(nextRunAfter(rec({ times: ["08:00"], days: ["mon", "tue", "wed", "thu", "fri"] }), new Date(2026, 10, 13, 9, 0), friday8), new Date(2026, 10, 16, 8, 0), "Friday after 8 goes to Monday");
});

test("an interval counts from its anchor, and a run missed during an outage fires once, on the grid", () => {
  const anchor = new Date(2026, 11, 1, 8, 0);
  const every2h = rec({ every_minutes: 120 });
  assert.deepEqual(nextRunAfter(every2h, anchor, anchor), new Date(2026, 11, 1, 10, 0));
  assert.deepEqual(nextRunAfter(every2h, new Date(2026, 11, 1, 15, 3), anchor), new Date(2026, 11, 1, 16, 0), "a 7-hour outage skips to the next slot");
  const weekdayHourly = rec({ every_minutes: 60, days: ["mon"] });
  assert.deepEqual(nextRunAfter(weekdayHourly, new Date(2026, 11, 1, 23, 30), anchor), new Date(2026, 11, 7, 0, 0), "Tuesday 11:30 PM skips to Monday");
});

test("several times a day fire one after another, and the next day starts again at the first", () => {
  const sprint = rec({ times: ["09:20", "13:10", "19:40"] });
  const fired: string[] = [];
  let at = new Date(2026, 11, 1, 8, 0);
  for (let i = 0; i < 4; i += 1) {
    at = nextRunAfter(sprint, at, at);
    fired.push(`${at.getDate()} ${at.getHours()}:${String(at.getMinutes()).padStart(2, "0")}`);
  }
  assert.deepEqual(fired, ["1 9:20", "1 13:10", "1 19:40", "2 9:20"]);
});

test("daylight saving keeps the wall time of a daily run, and an interval keeps elapsed time", () => {
  const daily7 = rec({ times: ["07:00"] });
  const beforeSpring = nextRunAfter(daily7, new Date(2026, 2, 7, 8, 0), new Date());
  assert.equal(beforeSpring?.toISOString(), "2026-03-08T11:00:00.000Z", "7 AM EDT on the change day");
  const beforeFall = nextRunAfter(daily7, new Date(2026, 9, 31, 8, 0), new Date());
  assert.equal(beforeFall?.toISOString(), "2026-11-01T12:00:00.000Z", "7 AM EST on the change day");
  const gap = nextRunAfter(rec({ times: ["02:30"] }), new Date(2026, 2, 8, 0, 0), new Date());
  assert.equal(gap?.getHours(), 3, "a time the spring change skips runs an hour later");
  const anchor = new Date("2026-03-08T06:00:00Z");
  assert.equal(nextRunAfter(rec({ every_minutes: 180 }), anchor, anchor)?.toISOString(), "2026-03-08T09:00:00.000Z", "three real hours");
});

test("every reads into a recurrence, and a wrong shape says what to write", () => {
  assert.deepEqual(recurrenceOf({ days: "weekdays", at: "8:00" }), rec({ times: ["08:00"], days: ["mon", "tue", "wed", "thu", "fri"] }));
  assert.deepEqual(recurrenceOf({ at: ["19:40", "09:20", "13:10", "09:20"] }).times, ["09:20", "13:10", "19:40"], "several times, sorted, once each");
  assert.equal(recurrenceOf({ days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], at: "09:30" }).days, null, "all seven days is every day");
  assert.deepEqual(recurrenceOf({ interval: "20m", max_runs: 3 }), rec({ every_minutes: 20, max_runs: 3 }));
  assert.throws(() => recurrenceOf({ days: "weekdays" }), /every needs at \(local times of day/);
  assert.throws(() => recurrenceOf({ at: "08:00", interval: "2h" }), /every.at and every.interval do not mix/);
  assert.throws(() => recurrenceOf({ interval: "2m" }), /at least 5 minutes/);
});

test("a cadence reads as the agent would say it", () => {
  assert.equal(cadenceLabel(null), "once");
  assert.equal(cadenceLabel(rec({ times: ["07:00"] })), "daily 7:00 AM");
  assert.equal(cadenceLabel(rec({ times: ["08:00"], days: ["mon", "tue", "wed", "thu", "fri"] })), "weekdays 8:00 AM");
  assert.equal(cadenceLabel(rec({ times: ["09:20", "13:10", "19:40"] })), "daily 9:20 AM, 1:10 PM, 7:40 PM");
  assert.equal(cadenceLabel(rec({ times: ["09:00", "13:30"], days: ["mon", "thu"] })), "Mon, Thu 9:00 AM, 1:30 PM");
  assert.equal(cadenceLabel(rec({ every_minutes: 150, max_runs: 4 }), 1), "every 2h 30m · 1 of 4 runs");
  assert.equal(cadenceLabel(rec({ every_minutes: 30, days: ["sat", "sun"] })), "every 30m on weekends");
});

const base: ReminderRow = {
  id: "00000000-0000-4000-8000-000000000001",
  agentId: "finance-specialist",
  title: "Morning money check",
  note: "Read the pending charges.",
  recurrence: rec({ times: ["07:30"], days: ["mon", "fri"] }),
  runs: 3,
  jobId: null,
  nextRunAt: new Date("2026-12-04T12:30:00Z"),
  lastRunAt: new Date("2026-11-30T12:30:00Z"),
  lastJobId: "00000000-0000-4000-8000-0000000000aa",
  active: true,
  createdAt: new Date("2026-11-01T00:00:00Z"),
};

test("the compat routine shape is the one the apps read before unification", () => {
  assert.deepEqual(toRoutineRecord(base), {
    id: base.id,
    agent_id: "finance-specialist",
    title: "Morning money check",
    procedure: "Read the pending charges.",
    at: "07:30",
    days: ["mon", "fri"],
    next_run_at: "2026-12-04T12:30:00.000Z",
    last_run_at: "2026-11-30T12:30:00.000Z",
    last_job_id: "00000000-0000-4000-8000-0000000000aa",
    active: true,
    created_at: "2026-11-01T00:00:00.000Z",
  });
  const several = toRoutineRecord({ ...base, title: null, note: "Sprint\nthree times a day", recurrence: rec({ times: ["09:20", "13:10"] }), nextRunAt: new Date("2026-12-04T18:10:00Z") });
  assert.equal(several.at, "13:10", "several times read as the next one");
  assert.equal(several.title, "Sprint", "an untitled one reads as its note's first line");
  const oneShot = { ...base, title: null, recurrence: null, jobId: "00000000-0000-4000-8000-0000000000bb" };
  assert.deepEqual(toLegacyReminderRecord(oneShot), { id: base.id, agent_id: "finance-specialist", job_id: oneShot.jobId, note: base.note, run_at: "2026-12-04T12:30:00.000Z" });
});

test("the new reminder record carries the recurrence with its kind", () => {
  const record = toReminderRecord(base);
  assert.deepEqual(record.recurrence, { kind: "weekly", at_local: ["07:30"], days: ["mon", "fri"], every_minutes: null, max_runs: null });
  assert.equal(record.runs, 3);
  assert.equal(toReminderRecord({ ...base, recurrence: null }).recurrence, null);
});
