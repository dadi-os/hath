import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { migrate } from "../src/db/migrate.js";
import { reminders } from "../src/db/schema.js";
import { executeTool } from "../src/runtime/tools.js";
import { setReminder } from "../src/tools/hath/reminders.js";
import { insertAgent, openTestDb, resetRuntime, testConfig } from "./helpers.js";
import { busyAgent, toolCall, yieldingRuntime } from "./reminder-helpers.js";

const config = testConfig();
const handle = await openTestDb();

before(async () => {
  await migrate(config);
});

after(async () => {
  await handle.close();
});

test("set_reminder needs one parameter for 'in 10 minutes'", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const runtime = yieldingRuntime(handle.db, config);
  const { ctx } = await busyAgent(runtime, agentId);

  const set = await executeTool(ctx, toolCall("set_reminder", { in: "10m", note: "check the reply" }));
  assert.equal(set.isError, false, set.content);
  const result = JSON.parse(set.content);
  assert.equal(result.cadence, "once");
  assert.match(result.next_run, /\(in 10m\)$/);
  const [row] = await handle.db.select().from(reminders).where(eq(reminders.agentId, agentId));
  assert.ok(Math.abs(row!.nextRunAt.getTime() - (Date.now() + 600_000)) < 5_000);
  await runtime.waitUntilIdle();
});

test("set_reminder refuses what it cannot read with a stable code, and the error teaches the right call", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const ctx = yieldingRuntime(handle.db, config).toolContext(agentId);
  const refused = async (input: unknown, pattern: RegExp, code?: string) => {
    const result = await executeTool(ctx, toolCall("set_reminder", input));
    assert.equal(result.isError, true, JSON.stringify(input));
    assert.match(result.content, pattern);
    assert.equal(result.audit.code, code);
  };
  await refused({ note: "x" }, /say when: in \("10m"/, "missing_when");
  await refused({ in: "10m" }, /note is needed for a new reminder/, "missing_note");
  await refused({ in: "10m", at: "18:00", note: "x" }, /give in or at, not both/, "invalid_request");
  await refused({ at: "6pm", note: "x" }, /is not a time: write "HH:MM"/, "invalid_when");
  await refused({ at: "2020-01-01T00:00:00Z", note: "x" }, /has already passed/, "time_passed");
  await refused({ every: { days: "weekdays" }, note: "x" }, /every needs at/, "invalid_cadence");
  await refused({ every: { at: "08:00", until: "Dec 20" }, note: "x" }, /is not an end: write a local date/, "invalid_until");
  await refused({ every: { at: "08:00", until: "2020-01-01" }, note: "x" }, /has already passed/, "time_passed");
  await refused({ in: "2d", every: { interval: "1h", until: new Date(Date.now() + 86_400_000).toISOString() }, note: "x" }, /ends it before its first run/, "invalid_until");
  await refused({ in: "10m", note: "x", job: "continue" }, /Unrecognized key/);
  await refused({ in: "10m", note: "x", action: "list" }, /Unrecognized key/);
  await refused({ in: "10m", note: "x", id: "00000000-0000-4000-8000-000000000999" }, /no reminder with that id/, "reminder_not_found");
  await refused({ in: "10m", note: "x", title: "x-replies" }, /is a handle, not a title: write a short sentence-case title/, "invalid_title");
  await refused({ in: "10m", note: "x", title: "reddit_sprint" }, /is a handle/, "invalid_title");
  assert.equal((await handle.db.select().from(reminders)).length, 0);
});

test("the same id changes a reminder: its cadence, or with in or at alone only its next run", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const runtime = yieldingRuntime(handle.db, config);
  const ctx = runtime.toolContext(agentId);

  const lone = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { at: "23:59", note: "night check" }))).content);
  assert.equal(lone.cadence, "once");

  const triage = await executeTool(ctx, toolCall("set_reminder", { title: "Email triage", every: { days: "weekdays", at: "08:00" }, note: "Run email triage: read the inbox, file, flag." }));
  assert.equal(triage.isError, false, triage.content);
  assert.equal(JSON.parse(triage.content).cadence, "weekdays 8:00 AM");
  const { id } = JSON.parse(triage.content);
  const changed = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { id, every: { days: "weekdays", at: "08:15" } }))).content);
  assert.equal(changed.changed, true);
  const rows = await handle.db.select().from(reminders).where(eq(reminders.title, "Email triage"));
  assert.equal(rows.length, 1, "the same id changes it");
  assert.equal(rows[0]?.note, "Run email triage: read the inbox, file, flag.", "a change without a note keeps it");
  assert.deepEqual(rows[0]?.recurrence?.times, ["08:15"]);

  const moved = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { id, in: "30m" }))).content);
  assert.match(moved.next_run, /\(in 30m\)$/);
  const [after] = await handle.db.select().from(reminders).where(eq(reminders.title, "Email triage"));
  assert.deepEqual(after?.recurrence?.times, ["08:15"], "in alone moves only the next run");
  await runtime.waitUntilIdle();
});

test("a new reminder with the same note as an active one is refused and names it, so one duty stays one reminder", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const runtime = yieldingRuntime(handle.db, config);
  const ctx = runtime.toolContext(agentId);
  const replies = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { title: "X replies", every: { at: "09:30" }, note: "Reply session." }))).content);
  const twin = await executeTool(ctx, toolCall("set_reminder", { title: "X replies later", every: { at: "13:30" }, note: "Reply session." }));
  assert.equal(twin.isError, true);
  assert.match(twin.content, new RegExp(`you already have this note as "X replies", id ${replies.id} \\(daily 9:30 AM\\); give its id to change it`));
  assert.equal(twin.audit.code, "duplicate");
  const widened = await executeTool(ctx, toolCall("set_reminder", { id: replies.id, every: { at: ["09:30", "13:30"] } }));
  assert.equal(JSON.parse(widened.content).cadence, "daily 9:30 AM, 1:30 PM");
  await executeTool(ctx, toolCall("cancel_reminder", { id: replies.id }));
  assert.equal((await executeTool(ctx, toolCall("set_reminder", { title: "again", every: { at: "10:00" }, note: "Reply session." }))).isError, false, "a cancelled one does not block");
  await runtime.waitUntilIdle();
});

test("an until shows in what set_reminder and list_reminders return", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const runtime = yieldingRuntime(handle.db, config);
  const ctx = runtime.toolContext(agentId);
  const day = new Date(Date.now() + 5 * 86_400_000);
  const until = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  const set = await executeTool(ctx, toolCall("set_reminder", { title: "Short run", every: { at: "08:00", until }, note: "Check the queue." }));
  assert.equal(set.isError, false, set.content);
  assert.match(JSON.parse(set.content).cadence, /^daily 8:00 AM until \w{3} \w{3} \d{1,2}$/);
  const [row] = await handle.db.select().from(reminders).where(eq(reminders.agentId, agentId));
  assert.equal(row?.recurrence?.until, new Date(day.getFullYear(), day.getMonth(), day.getDate(), 23, 59, 59, 999).toISOString());
  const listed = JSON.parse((await executeTool(ctx, toolCall("list_reminders", {}))).content);
  assert.match(listed.reminders[0].cadence, / until /);
  await runtime.waitUntilIdle();
});

test("set_reminder's schema is the agent's manual: when, note and title, and every's fields", () => {
  const schema = setReminder.inputSchema as { properties: Record<string, { properties?: object }> };
  assert.deepEqual(Object.keys(schema.properties).sort(), ["at", "every", "id", "in", "note", "title"]);
  assert.deepEqual(Object.keys(schema.properties.every!.properties!).sort(), ["at", "days", "interval", "max_runs", "until"]);
});

test("titles are not unique: the same title twice makes two reminders, and a title alone never changes one", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const ctx = yieldingRuntime(handle.db, config).toolContext(agentId);
  const first = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { title: "Check the reply", in: "1h", note: "Look at the first thread." }))).content);
  const second = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { title: "Check the reply", in: "2h", note: "Look at the second thread." }))).content);
  assert.notEqual(first.id, second.id);
  assert.equal(second.changed, false);
  const rows = await handle.db.select().from(reminders).where(eq(reminders.title, "Check the reply"));
  assert.equal(rows.length, 2);
  const retitled = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { id: first.id, title: "Check the first reply" }))).content);
  assert.deepEqual([retitled.changed, retitled.title], [true, "Check the first reply"]);
});
