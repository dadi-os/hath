import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { jobs, messages, reminders } from "../src/db/schema.js";
import { executeTool } from "../src/runtime/tools.js";
import type { DwarChatRequest } from "../src/types/domain.js";
import { insertAgent, mockDwar, mockGhar, mockNas, mockYaad, openTestDb, resetRuntime, testConfig } from "./helpers.js";
import { openedJob, toolCall, turnTexts, yieldingRuntime } from "./reminder-helpers.js";

const config = testConfig();
const handle = await openTestDb();

before(async () => {
  await migrate(config);
});

after(async () => {
  await handle.close();
});

test("a due cadence opens a fresh job with no requester, shows its note, and closes its previous run", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "duty-runner", systemPrompt: "runner" });
  const requests: DwarChatRequest[] = [];
  const runtime = yieldingRuntime(handle.db, config, (request) => requests.push(structuredClone(request)));
  const [reminder] = await handle.db
    .insert(reminders)
    .values({
      id: "00000000-0000-4000-8000-0000000000a1",
      agentId,
      title: "Morning due check",
      note: "Read D2L and record what is due.",
      recurrence: { times: ["07:00"], days: null, every_minutes: null, max_runs: null },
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
  const agentId = await insertAgent(handle.db, { id: "duty-runner", systemPrompt: "runner" });
  const runtime = yieldingRuntime(handle.db, config);
  const anchor = new Date(Date.now() - 7 * 3_600_000 - 60_000);
  await handle.db.insert(reminders).values({
    id: "00000000-0000-4000-8000-0000000000a2",
    agentId,
    title: "Every 2h",
    note: "Check.",
    recurrence: { times: null, days: null, every_minutes: 120, max_runs: 2 },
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
  const runtime = yieldingRuntime(handle.db, config, (request) => requests.push(structuredClone(request)));
  const { job, ctx } = await openedJob(runtime, handle.db, agentId);
  const set = await executeTool(ctx, toolCall("set_reminder", { at: new Date(Date.now() + 3_600_000).toISOString(), note: "call mom" }));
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

  await executeTool(ctx, toolCall("set_reminder", { in: "5m", note: "never" }));
  await handle.db.update(jobs).set({ state: "stopped", stoppedAt: new Date(), stoppedBy: "ankur" }).where(eq(jobs.id, job.id));
  const before = (await handle.db.select().from(messages)).length;
  await runtime.scheduler.tick(new Date(Date.now() + 600_000));
  await runtime.waitUntilIdle();
  assert.equal((await handle.db.select().from(reminders)).length, 0);
  assert.equal((await handle.db.select().from(messages)).length, before, "nothing delivered into a stopped job");
});

test("GET /agents/:id/reminders lists one-shots and cadences next run first, and DELETE /reminders/:id cancels as Ankur", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const runtime = yieldingRuntime(handle.db, config);
  const app = await buildApp(config, { db: handle.db, sql: handle.sql, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas: mockNas(), runtime });
  const { job, ctx } = await openedJob(runtime, handle.db, agentId);
  const cadence = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { title: "Weekly", every: { days: ["sun"], at: "13:00" }, note: "Do it." }))).content);
  const once = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { in: "2h", note: "check back" }))).content);

  const list = (await app.inject({ method: "GET", url: `/agents/${agentId}/reminders` })).json();
  assert.deepEqual(list.reminders.map((row: { id: string }) => row.id), [once.id, cadence.id], "next run first");
  const [first, second] = list.reminders;
  assert.deepEqual(Object.keys(first).sort(), ["active", "agent_id", "created_at", "id", "job_id", "last_job_id", "last_run_at", "next_run_at", "note", "recurrence", "runs", "title"]);
  assert.deepEqual([first.title, first.note, first.recurrence, first.job_id, first.active], [null, "check back", null, job.id, true]);
  assert.deepEqual(second.recurrence, { kind: "weekly", at_local: ["13:00"], days: ["sun"], every_minutes: null, max_runs: null });
  assert.equal(second.job_id, null);

  assert.equal((await app.inject({ method: "DELETE", url: `/reminders/${cadence.id}` })).json().reminder_id, cadence.id);
  assert.equal((await app.inject({ method: "DELETE", url: `/reminders/${once.id}` })).json().reminder_id, once.id);
  assert.equal((await app.inject({ method: "DELETE", url: `/reminders/${once.id}` })).statusCode, 404);
  assert.equal((await handle.db.select().from(reminders)).length, 0);
  await runtime.waitUntilIdle();
  await app.close();
});

test("a one-shot set outside any job wakes the agent in a fresh job with its note", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const requests: DwarChatRequest[] = [];
  const runtime = yieldingRuntime(handle.db, config, (request) => requests.push(structuredClone(request)));
  const set = await executeTool(runtime.toolContext(agentId), toolCall("set_reminder", { in: "5m", note: "Read the class page." }));
  assert.equal(JSON.parse(set.content).job, "opens a fresh job");
  await runtime.scheduler.tick(new Date(Date.now() + 600_000));
  await runtime.waitUntilIdle();
  const [job] = await handle.db.select().from(jobs).where(eq(jobs.agentId, agentId));
  assert.equal(job?.requesterId, agentId);
  assert.match(turnTexts(requests[0]!).join("\n"), /\[Reminder\] Read the class page\./);
  assert.equal((await handle.db.select().from(reminders)).length, 0);
});

