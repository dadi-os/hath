import assert from "node:assert/strict";
import { test } from "node:test";
import { cadenceLabel, endsBefore, nextRunAfter, parseDays, parseDuration, parseTimeOfDay, recurrenceKind, resolveAt, resolveUntil, ReminderError } from "../src/runtime/reminders.js";
import { recurrenceOf } from "../src/tools/hath/reminders.js";
import { toReminderRecord } from "../src/serialize.js";
import type { ReminderRow } from "../src/db/schema.js";
import type { Recurrence } from "../src/types/domain.js";

// The box's zone in CI and on the box; the DST cases below are this zone's 2026 changes.
process.env.TZ = "America/New_York";

const rec = (over: Partial<Recurrence>): Recurrence => ({ times: null, days: null, every_minutes: null, max_runs: null, until: null, ...over });
const setAt = new Date("2026-12-01T15:00:00-05:00");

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
  assert.deepEqual(recurrenceOf({ days: "weekdays", at: "8:00" }, setAt), rec({ times: ["08:00"], days: ["mon", "tue", "wed", "thu", "fri"] }));
  assert.deepEqual(recurrenceOf({ at: ["19:40", "09:20", "13:10", "09:20"] }, setAt).times, ["09:20", "13:10", "19:40"], "several times, sorted, once each");
  assert.equal(recurrenceOf({ days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], at: "09:30" }, setAt).days, null, "all seven days is every day");
  assert.deepEqual(recurrenceOf({ interval: "20m", max_runs: 3 }, setAt), rec({ every_minutes: 20, max_runs: 3 }));
  assert.throws(() => recurrenceOf({ days: "weekdays" }, setAt), /every needs at \(local times of day/);
  assert.throws(() => recurrenceOf({ at: "08:00", interval: "2h" }, setAt), /every.at and every.interval do not mix/);
  assert.throws(() => recurrenceOf({ interval: "2m" }, setAt), /at least 5 minutes/);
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
  nextRunAt: new Date("2026-12-04T12:30:00Z"),
  lastRunAt: new Date("2026-11-30T12:30:00Z"),
  active: true,
  createdAt: new Date("2026-11-01T00:00:00Z"),
};

test("the new reminder record carries the recurrence with its kind", () => {
  const record = toReminderRecord(base);
  assert.deepEqual(record.recurrence, { kind: "weekly", at_local: ["07:30"], days: ["mon", "fri"], every_minutes: null, max_runs: null, until: null });
  assert.equal(record.runs, 3);
  assert.equal(toReminderRecord({ ...base, recurrence: null }).recurrence, null);
});

test("until is a local date through the end of that day, a local date-time or an instant, after now and within a year", () => {
  assert.equal(resolveUntil("2026-12-20", setAt).toISOString(), new Date("2026-12-20T23:59:59.999-05:00").toISOString());
  assert.equal(resolveUntil("2026-12-20T18:00", setAt).toISOString(), new Date("2026-12-20T18:00:00-05:00").toISOString());
  assert.equal(resolveUntil("2026-12-20T23:00:00Z", setAt).toISOString(), "2026-12-20T23:00:00.000Z");
  const code = (value: string) => {
    try {
      resolveUntil(value, setAt);
    } catch (err) {
      return (err as ReminderError).code;
    }
    return "accepted";
  };
  assert.equal(code("Dec 20"), "invalid_until");
  assert.equal(code("2026-02-30"), "invalid_until");
  assert.equal(code("18:00"), "invalid_until", "a bare time is no end");
  assert.equal(code("2026-11-30"), "time_passed");
  assert.equal(code("2028-01-01"), "too_far");
  assert.deepEqual(recurrenceOf({ at: "08:00", until: "2026-12-20" }, setAt).until, new Date("2026-12-20T23:59:59.999-05:00").toISOString());
});

test("a run at the end of the until day still runs, and the next one, past it, ends the cadence", () => {
  const daily = recurrenceOf({ at: "23:30", until: "2026-12-20" }, setAt);
  const last = nextRunAfter(daily, new Date("2026-12-20T12:00:00-05:00"), setAt);
  assert.equal(last.toISOString(), new Date("2026-12-20T23:30:00-05:00").toISOString());
  assert.equal(endsBefore(daily, last), false, "the run on the last day runs");
  assert.equal(endsBefore(daily, nextRunAfter(daily, last, setAt)), true, "the next day's is past until");
  assert.equal(endsBefore(rec({ times: ["08:00"] }), new Date("2099-01-01T00:00:00Z")), false, "no until runs on");
  assert.equal(cadenceLabel(daily), "daily 11:30 PM until Sun Dec 20");
  assert.equal(cadenceLabel({ ...daily, until: new Date("2026-12-20T18:00:00-05:00").toISOString(), max_runs: 5 }, 2), "daily 11:30 PM until Sun Dec 20 6:00 PM · 2 of 5 runs");
});

test("the reminder record serves until as an instant, and null for a cadence that runs on or was set before until existed", () => {
  const until = new Date("2026-12-20T23:59:59.999-05:00").toISOString();
  assert.equal(toReminderRecord({ ...base, recurrence: rec({ times: ["07:30"], until }) }).recurrence?.until, until);
  const { until: _absent, ...older } = rec({ times: ["07:30"] });
  assert.equal(toReminderRecord({ ...base, recurrence: older }).recurrence?.until, null);
});
