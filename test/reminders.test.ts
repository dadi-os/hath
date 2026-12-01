import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { jobs, legacyReminders, legacyRoutines, messages, reminders } from "../src/db/schema.js";
import { applyUnification, planUnification, verifyUnification } from "../src/db/unify-reminders.js";
import { createRuntime } from "../src/runtime/engine.js";
import { deliverUserMessage } from "../src/runtime/deliver.js";
import { executeTool } from "../src/runtime/tools.js";
import { remindMe } from "../src/tools/hath/reminders.js";
import type { DwarChatRequest } from "../src/types/domain.js";
import { insertAgent, mockDwar, mockGhar, mockNas, mockYaad, openTestDb, resetRuntime, silentLog, testConfig } from "./helpers.js";

const config = testConfig();
const handle = await openTestDb();

before(async () => {
  await migrate(config);
});

after(async () => {
  await handle.close();
});

function harness(work?: (request: DwarChatRequest) => void) {
  const dwar = mockDwar({
    agent: (request) => {
      work?.(request);
      return { provider: "anthropic", content: [{ type: "tool_use", id: "y", name: "yield", input: {} }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
    },
  });
  const runtime = createRuntime({ db: handle.db, dwar, yaad: mockYaad(), ghar: mockGhar(), nas: mockNas(), config, log: silentLog });
  return { runtime, dwar };
}

/** The text of every user turn of a request, one per entry. */
function turnTexts(request: DwarChatRequest): string[] {
  return request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)));
}

const call = (name: string, input: unknown) => ({ type: "tool_use" as const, id: `${name}-1`, name, input });

/** An agent with an open job Ankur gave it, and a tool context on that job. */
async function inJob(runtime: ReturnType<typeof harness>["runtime"], agentId: string) {
  await deliverUserMessage(runtime.deliver, agentId, "remind me later");
  await runtime.waitUntilIdle();
  const [job] = await handle.db.select().from(jobs).where(eq(jobs.agentId, agentId));
  return { job: job!, ctx: { ...runtime.toolContext(agentId), jobId: job!.id } };
}

test("remind_me needs one parameter for 'in 10 minutes', and continues the job it was set in", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const { runtime } = harness();
  const { job, ctx } = await inJob(runtime, agentId);

  const set = await executeTool(ctx, call("remind_me", { in: "10m", note: "check the reply" }));
  assert.equal(set.isError, false, set.content);
  const result = JSON.parse(set.content);
  assert.equal(result.cadence, "once");
  assert.equal(result.job, `continues job #${job.openedSeq}`);
  assert.match(result.next_run, /\(in 10m\)$/);
  const [row] = await handle.db.select().from(reminders).where(eq(reminders.agentId, agentId));
  assert.equal(row?.jobId, job.id);
  assert.ok(Math.abs(row!.nextRunAt.getTime() - (Date.now() + 600_000)) < 5_000);
  await runtime.waitUntilIdle();
});

test("remind_me refuses what it cannot read, and the error teaches the right call", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const { runtime } = harness();
  const ctx = runtime.toolContext(agentId);
  const refused = async (input: unknown, pattern: RegExp) => {
    const result = await executeTool(ctx, call("remind_me", input));
    assert.equal(result.isError, true, JSON.stringify(input));
    assert.match(result.content, pattern);
  };
  await refused({ note: "x" }, /say when: in \("10m"/);
  await refused({ in: "10m" }, /note is needed for a new reminder/);
  await refused({ in: "10m", at: "18:00", note: "x" }, /give in or at, not both/);
  await refused({ at: "6pm", note: "x" }, /is not a time: write "HH:MM"/);
  await refused({ at: "2020-01-01T00:00:00Z", note: "x" }, /has already passed/);
  await refused({ every: { days: "weekdays" }, note: "x" }, /every needs at/);
  await refused({ in: "10m", note: "x", job: "continue" }, /job "continue" needs a job/);
  await refused({ id: "00000000-0000-4000-8000-000000000999", in: "5m" }, /you have no reminder .*"action": "list"/);
  await refused({ action: "list", in: "5m" }, /action "list" does not take in/);
  await refused({ action: "cancel" }, /exactly one of id, title or title_prefix/);
  await refused({ in: "10m", note: "x", to: "someone" }, /Unrecognized key/);
  assert.equal((await handle.db.select().from(reminders)).length, 0);
});

test("a one-shot outside any job opens a fresh job; a recurring one with a title is set, changed and snoozed by that title", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const { runtime } = harness();
  const ctx = runtime.toolContext(agentId);

  const lone = JSON.parse((await executeTool(ctx, call("remind_me", { at: "23:59", note: "night check" }))).content);
  assert.equal(lone.job, "opens a fresh job");

  const triage = await executeTool(ctx, call("remind_me", { title: "Email triage", every: { days: "weekdays", at: "08:00" }, note: "Run email triage: read the inbox, file, flag." }));
  assert.equal(triage.isError, false, triage.content);
  assert.equal(JSON.parse(triage.content).cadence, "weekdays 8:00 AM");
  assert.equal(JSON.parse(triage.content).job, "opens a fresh job each run");
  const changed = JSON.parse((await executeTool(ctx, call("remind_me", { title: "Email triage", every: { days: "weekdays", at: "08:15" } }))).content);
  assert.equal(changed.changed, true);
  const rows = await handle.db.select().from(reminders).where(eq(reminders.title, "Email triage"));
  assert.equal(rows.length, 1, "the same title changes it");
  assert.equal(rows[0]?.note, "Run email triage: read the inbox, file, flag.", "a change without a note keeps it");
  assert.deepEqual(rows[0]?.recurrence?.times, ["08:15"]);

  const refusedSnooze = await executeTool(ctx, call("remind_me", { action: "snooze", title: "Email triage", every: { at: "09:00" } }));
  assert.match(refusedSnooze.content, /action "snooze" does not take every/);
  const snoozed = JSON.parse((await executeTool(ctx, call("remind_me", { action: "snooze", title: "Email triage", in: "30m" }))).content);
  assert.match(snoozed.next_run, /\(in 30m\)$/);
  const [after] = await handle.db.select().from(reminders).where(eq(reminders.title, "Email triage"));
  assert.deepEqual(after?.recurrence?.times, ["08:15"], "a snooze moves only the next run");

  const listed = JSON.parse((await executeTool(ctx, call("remind_me", { action: "list" }))).content);
  assert.equal(listed.reminders.length, 2);
  await runtime.waitUntilIdle();
});

test("cancel ends a cadence by title, a family by prefix, and only the caller's own", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const otherId = await insertAgent(handle.db, { id: "other-agent", systemPrompt: "agent" });
  const { runtime } = harness();
  const ctx = runtime.toolContext(agentId);
  for (const time of ["08:15", "11:30", "14:30"]) {
    await executeTool(ctx, call("remind_me", { title: `x-post-${time.replace(":", "")}`, every: { at: time }, note: "Post." }));
  }
  await executeTool(ctx, call("remind_me", { title: "once", in: "1h", note: "x" }));
  assert.equal((await executeTool(runtime.toolContext(otherId), call("remind_me", { action: "cancel", title: "once" }))).isError, true, "not another's");
  assert.equal((await executeTool(ctx, call("remind_me", { action: "cancel", title: "once", id: "00000000-0000-4000-8000-000000000001" }))).isError, true, "exactly one selector");

  const family = JSON.parse((await executeTool(ctx, call("remind_me", { action: "cancel", title_prefix: "x-post-" }))).content);
  assert.equal(family.cancelled.length, 3);
  const once = await executeTool(ctx, call("remind_me", { action: "cancel", title: "once" }));
  assert.equal(once.isError, false, once.content);
  const rows = await handle.db.select().from(reminders).where(eq(reminders.agentId, agentId));
  assert.equal(rows.length, 3, "a cancelled one-shot is gone, a cancelled cadence stays inactive");
  assert.ok(rows.every((row) => !row.active));

  const revived = JSON.parse((await executeTool(ctx, call("remind_me", { title: "x-post-0815" }))).content);
  assert.equal(revived.changed, true);
  const [back] = await handle.db.select().from(reminders).where(eq(reminders.title, "x-post-0815"));
  assert.equal(back?.active, true, "remind_me with its title starts it again");
  assert.ok(back!.nextRunAt.getTime() > Date.now());
  await runtime.waitUntilIdle();
});

test("the retired routine tools answer with how to call remind_me instead", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "routine-owner", systemPrompt: "owner" });
  const { runtime } = harness();
  const ctx = runtime.toolContext(agentId);
  const set = await executeTool(ctx, call("set_routine", { title: "Morning due check", procedure: "Read D2L.", at: "07:00" }));
  assert.equal(set.isError, true);
  assert.match(set.content, /^set_routine no longer exists: use remind_me with title, note and every/);
  assert.match((await executeTool(ctx, call("end_routine", { title: "x" }))).content, /action "cancel"/);
  assert.match((await executeTool(ctx, call("list_routines", {}))).content, /action "list"/);
  assert.match((await executeTool(ctx, call("schedule_message", {}))).content, /^unknown tool: schedule_message$/);
  assert.equal((await handle.db.select().from(reminders)).length, 0);
});

test("a due cadence opens a fresh job with no requester, shows its note, and closes its previous run", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "routine-runner", systemPrompt: "runner" });
  const requests: DwarChatRequest[] = [];
  const { runtime } = harness((request) => requests.push(structuredClone(request)));
  const [reminder] = await handle.db
    .insert(reminders)
    .values({
      id: "00000000-0000-4000-8000-0000000000a1",
      agentId,
      title: "Morning due check",
      note: "Read D2L and record what is due.",
      recurrence: { times: ["07:00"], days: null, month_days: null, every_minutes: null, between: null, until: null, max_runs: null },
      nextRunAt: new Date(Date.now() - 1_000),
    })
    .returning();

  await runtime.scheduler.tick(new Date());
  await runtime.waitUntilIdle();

  const [first] = await handle.db.select().from(jobs).where(eq(jobs.agentId, agentId));
  assert.equal(first?.requesterId, agentId, "no one asked");
  assert.equal(first?.reminderId, reminder!.id);
  const [after1] = await handle.db.select().from(reminders).where(eq(reminders.id, reminder!.id));
  assert.equal(after1?.lastJobId, first?.id);
  assert.equal(after1?.runs, 1);
  assert.ok(after1!.nextRunAt.getTime() > Date.now());
  const [notice] = await handle.db.select().from(messages).where(eq(messages.jobId, first!.id));
  assert.equal(notice?.kind, "notice");
  const [wake] = await handle.sql`SELECT reason_kind, reason_ref FROM wakes WHERE agent_id = ${agentId}`;
  assert.deepEqual([wake?.reason_kind, wake?.reason_ref], ["schedule", reminder!.id], "the apps' wake reason is unchanged");

  const texts = turnTexts(requests[0]!).join("\n");
  assert.match(texts, new RegExp(`\\[Wake\\] your reminder "Morning due check" · job #${first!.openedSeq} \\(your reminder, no requester\\)`));
  assert.match(texts, /\[Reminder "Morning due check"\] yours · daily 7:00 AM · first run\nRead D2L and record what is due\./);

  await handle.db.update(reminders).set({ nextRunAt: new Date(Date.now() - 1_000) }).where(eq(reminders.id, reminder!.id));
  await runtime.scheduler.tick(new Date());
  await runtime.waitUntilIdle();
  const all = await handle.db.select().from(jobs).where(eq(jobs.agentId, agentId));
  assert.equal(all.length, 2);
  assert.equal(all.find((row) => row.id === first!.id)?.state, "done", "the previous run is closed");
});

test("a missed run fires once after an outage, and max_runs ends a cadence", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "routine-runner", systemPrompt: "runner" });
  const { runtime } = harness();
  const anchor = new Date(Date.now() - 7 * 3_600_000 - 60_000);
  await handle.db.insert(reminders).values({
    id: "00000000-0000-4000-8000-0000000000a2",
    agentId,
    title: "Every 2h",
    note: "Check.",
    recurrence: { times: null, days: null, month_days: null, every_minutes: 120, between: null, until: null, max_runs: 2 },
    nextRunAt: anchor,
  });
  const now = new Date();
  await runtime.scheduler.tick(now);
  await runtime.scheduler.tick(now);
  await runtime.waitUntilIdle();
  assert.equal((await handle.db.select().from(jobs).where(eq(jobs.agentId, agentId))).length, 1, "seven missed hours fire once");
  const [row] = await handle.db.select().from(reminders);
  assert.equal(row?.runs, 1);
  assert.equal((row!.nextRunAt.getTime() - anchor.getTime()) % 7_200_000, 0, "the next run stays on the grid");
  assert.ok(row!.nextRunAt.getTime() > now.getTime());

  await runtime.scheduler.tick(new Date(row!.nextRunAt.getTime() + 1));
  await runtime.waitUntilIdle();
  const [ended] = await handle.db.select().from(reminders);
  assert.deepEqual([ended?.runs, ended?.active], [2, false], "the second of two runs ends it");
});

test("a one-shot fires into its job once and reopens a done job; a stopped job's reminder is dropped", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const requests: DwarChatRequest[] = [];
  const { runtime } = harness((request) => requests.push(structuredClone(request)));
  const { job, ctx } = await inJob(runtime, agentId);
  const set = await executeTool(ctx, call("remind_me", { at: new Date(Date.now() + 3_600_000).toISOString(), note: "call mom" }));
  assert.equal(set.isError, false, set.content);
  await handle.db.update(jobs).set({ state: "done" }).where(eq(jobs.id, job.id));

  requests.length = 0;
  await runtime.scheduler.tick(new Date(Date.now() + 7_200_000));
  await runtime.waitUntilIdle();
  assert.equal((await handle.db.select().from(reminders)).length, 0, "it fires once");
  assert.equal((await handle.db.select().from(jobs).where(eq(jobs.id, job.id)))[0]?.state, "open");
  const texts = turnTexts(requests[0]!).join("\n");
  assert.match(texts, new RegExp(`\\[Wake\\] your reminder · job #${job.openedSeq} \\(continues\\)`));
  assert.match(texts, /\[Reminder\] call mom/);

  await executeTool(ctx, call("remind_me", { in: "5m", note: "never" }));
  await handle.db.update(jobs).set({ state: "stopped", stoppedAt: new Date(), stoppedBy: "ankur" }).where(eq(jobs.id, job.id));
  const before = (await handle.db.select().from(messages)).length;
  await runtime.scheduler.tick(new Date(Date.now() + 600_000));
  await runtime.waitUntilIdle();
  assert.equal((await handle.db.select().from(reminders)).length, 0);
  assert.equal((await handle.db.select().from(messages)).length, before, "nothing delivered into a stopped job");
});

test("GET /agents/:id/reminders is one list; the compat GET /agents/:id/routines and both DELETEs keep the old shapes", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const { runtime } = harness();
  const app = await buildApp(config, { db: handle.db, sql: handle.sql, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas: mockNas(), runtime });
  const { job, ctx } = await inJob(runtime, agentId);
  const cadence = JSON.parse((await executeTool(ctx, call("remind_me", { title: "Weekly", every: { days: ["sun"], at: "13:00" }, note: "Do it." }))).content);
  const once = JSON.parse((await executeTool(ctx, call("remind_me", { in: "2h", note: "check back" }))).content);

  const list = (await app.inject({ method: "GET", url: `/agents/${agentId}/reminders` })).json();
  assert.equal(list.reminders.length, 2);
  assert.deepEqual(list.reminders.find((row: { id: string }) => row.id === once.id), {
    ...list.reminders.find((row: { id: string }) => row.id === once.id),
    title: null,
    note: "check back",
    recurrence: null,
    job_id: job.id,
    active: true,
  });
  assert.equal(list.reminders.find((row: { id: string }) => row.id === cadence.id).recurrence.kind, "weekly");

  const compat = (await app.inject({ method: "GET", url: `/agents/${agentId}/routines` })).json();
  assert.deepEqual(Object.keys(compat).sort(), ["reminders", "routines"]);
  assert.deepEqual(Object.keys(compat.routines[0]).sort(), ["active", "agent_id", "at", "created_at", "days", "id", "last_job_id", "last_run_at", "next_run_at", "procedure", "title"]);
  assert.deepEqual([compat.routines[0].title, compat.routines[0].procedure, compat.routines[0].at, compat.routines[0].days], ["Weekly", "Do it.", "13:00", ["sun"]]);
  assert.deepEqual(Object.keys(compat.reminders[0]).sort(), ["agent_id", "id", "job_id", "note", "run_at"]);
  assert.equal(compat.reminders[0].job_id, job.id);

  assert.equal((await app.inject({ method: "DELETE", url: `/routines/${cadence.id}` })).json().routine_id, cadence.id);
  assert.equal((await app.inject({ method: "DELETE", url: `/reminders/${once.id}` })).json().reminder_id, once.id);
  assert.equal((await app.inject({ method: "DELETE", url: `/reminders/${once.id}` })).statusCode, 404);
  assert.equal((await handle.db.select().from(reminders)).length, 0);
  await runtime.waitUntilIdle();
  await app.close();
});

test("the unification copies legacy routines and reminders with their ids and instants, idempotently, and refuses an authored reminder", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "legacy-agent", systemPrompt: "agent" });
  const { runtime } = harness();
  const { job } = await inJob(runtime, agentId);
  const next = new Date("2030-01-07T12:00:00Z");
  await handle.db.insert(legacyRoutines).values([
    { id: "00000000-0000-4000-8000-0000000000c1", agentId, title: "Weekly RCPD check", procedure: "Read AccessMSU.", atLocal: "09:00", days: ["thu"], nextRunAt: next, lastRunAt: new Date("2029-12-31T14:00:00Z"), lastJobId: job.id, active: true, createdAt: new Date("2026-11-21T19:31:21Z") },
    { id: "00000000-0000-4000-8000-0000000000c2", agentId, title: "Evening message", procedure: "Send it.", atLocal: "21:00", days: null, nextRunAt: next, active: false },
  ]);
  await handle.db.insert(legacyReminders).values({ id: "00000000-0000-4000-8000-0000000000c3", agentId, jobId: job.id, note: "Check the mail.", runAt: next });

  const plan = await planUnification(handle.db);
  assert.deepEqual(plan.map((entry) => [entry.source, entry.status]), [["routine", "new"], ["routine", "new"], ["reminder", "new"]]);
  assert.equal((await handle.db.select().from(reminders)).length, 0, "a dry run writes nothing");
  assert.deepEqual(await applyUnification(handle.db), { written: 3, present: 0 });
  assert.deepEqual(await applyUnification(handle.db), { written: 0, present: 3 }, "a rerun writes nothing");

  const [weekly] = await handle.db.select().from(reminders).where(eq(reminders.id, "00000000-0000-4000-8000-0000000000c1"));
  assert.deepEqual([weekly?.title, weekly?.note, weekly?.recurrence?.times, weekly?.recurrence?.days, weekly?.nextRunAt.toISOString(), weekly?.lastJobId, weekly?.jobId, weekly?.createdAt.toISOString()], [
    "Weekly RCPD check", "Read AccessMSU.", ["09:00"], ["thu"], next.toISOString(), job.id, null, "2026-11-21T19:31:21.000Z",
  ]);
  const [oneShot] = await handle.db.select().from(reminders).where(eq(reminders.id, "00000000-0000-4000-8000-0000000000c3"));
  assert.deepEqual([oneShot?.recurrence, oneShot?.jobId, oneShot?.nextRunAt.toISOString()], [null, job.id, next.toISOString()]);
  assert.equal((await handle.db.select().from(reminders).where(eq(reminders.id, "00000000-0000-4000-8000-0000000000c2")))[0]?.active, false);
  assert.deepEqual((await verifyUnification(handle.db)).problems, []);
  assert.equal((await handle.db.select().from(legacyRoutines)).length, 2, "the legacy tables are only read");

  await handle.db.insert(legacyReminders).values({ id: "00000000-0000-4000-8000-0000000000c4", agentId, authorId: agentId, note: "authored", runAt: next });
  await assert.rejects(applyUnification(handle.db), /author_id legacy-agent cannot be expressed/);
  await runtime.waitUntilIdle();
});

test("remind_me's schema is the agent's manual: one tool with an action, when, note, title, id and job, and every's fields", () => {
  const schema = remindMe.inputSchema as { properties: Record<string, { properties?: object }> };
  assert.deepEqual(Object.keys(schema.properties).sort(), ["action", "agent_id", "at", "every", "id", "in", "include_ended", "job", "note", "title", "title_prefix"]);
  assert.deepEqual(Object.keys(schema.properties.every!.properties!).sort(), ["at", "between", "days", "interval", "jitter", "max_runs", "month_days", "until"]);
});

test("a one-shot set outside any job wakes the agent in a fresh job with its note", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const requests: DwarChatRequest[] = [];
  const { runtime } = harness((request) => requests.push(structuredClone(request)));
  const set = await executeTool(runtime.toolContext(agentId), call("remind_me", { in: "5m", note: "Read the class page." }));
  assert.equal(JSON.parse(set.content).job, "opens a fresh job");
  await runtime.scheduler.tick(new Date(Date.now() + 600_000));
  await runtime.waitUntilIdle();
  const [job] = await handle.db.select().from(jobs).where(eq(jobs.agentId, agentId));
  assert.equal(job?.requesterId, agentId);
  assert.match(turnTexts(requests[0]!).join("\n"), /\[Reminder\] Read the class page\./);
  assert.equal((await handle.db.select().from(reminders)).length, 0);
});
