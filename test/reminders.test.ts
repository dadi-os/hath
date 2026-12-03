import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { agents, messages, reminders } from "../src/db/schema.js";
import { executeTool } from "../src/runtime/tools.js";
import type { DwarChatRequest } from "../src/types/domain.js";
import { insertAgent, mockDwar, mockGhar, mockNas, mockYaad, openTestDb, resetRuntime, testConfig } from "./helpers.js";
import { busyAgent, toolCall, turnTexts, yieldingRuntime } from "./reminder-helpers.js";

const config = testConfig();
const handle = await openTestDb();

before(async () => {
  await migrate(config);
});

after(async () => {
  await handle.close();
});

test("a due cadence starts its agent with the note as a reminder message carrying its title", async () => {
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

  const [after1] = await handle.db.select().from(reminders).where(eq(reminders.id, reminder!.id));
  assert.equal(after1?.runs, 1);
  assert.ok(after1!.lastRunAt !== null, "last_run_at records the firing");
  assert.ok(after1!.nextRunAt.getTime() > Date.now());
  const [fired] = await handle.db.select().from(messages).where(eq(messages.toAgentId, agentId));
  assert.deepEqual([fired?.kind, fired?.fromAgentId, fired?.reminderTitle, fired?.content], ["reminder", agentId, "Morning due check", "Read D2L and record what is due."]);
  const [agent] = await handle.db.select({ handledSeq: agents.handledSeq }).from(agents).where(eq(agents.id, agentId));
  assert.equal(agent?.handledSeq, fired?.seq, "the firing started work that handled it");

  const last = turnTexts(requests[0]!).at(-1)!;
  assert.match(last, /^\[Reminder "Morning due check" · [^\]]+\]\nRead D2L and record what is due\.$/);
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
  assert.equal((await handle.db.select().from(messages).where(eq(messages.kind, "reminder"))).length, 1, "seven missed hours fire once");
  const [row] = await handle.db.select().from(reminders);
  assert.equal(row?.runs, 1);
  assert.equal((row!.nextRunAt.getTime() - anchor.getTime()) % 7_200_000, 0, "the next run stays on the grid");
  assert.ok(row!.nextRunAt.getTime() > now.getTime());

  await runtime.scheduler.tick(new Date(row!.nextRunAt.getTime() + 1));
  await runtime.waitUntilIdle();
  const [ended] = await handle.db.select().from(reminders);
  assert.deepEqual([ended?.runs, ended?.active], [2, false], "the second of two runs ends it");
});

test("a cadence fires on its until and ends when its next run would pass it", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "until-runner", systemPrompt: "runner" });
  const runtime = yieldingRuntime(handle.db, config);
  const due = new Date(Date.now() - 60_000);
  await handle.db.insert(reminders).values({
    id: "00000000-0000-4000-8000-0000000000a3",
    agentId,
    title: "Every 2h until now",
    note: "Check.",
    recurrence: { times: null, days: null, every_minutes: 120, max_runs: null, until: due.toISOString() },
    nextRunAt: due,
  });
  await runtime.scheduler.tick(new Date());
  await runtime.waitUntilIdle();
  assert.equal((await handle.db.select().from(messages).where(eq(messages.kind, "reminder"))).length, 1, "a run exactly at until runs");
  const [ended] = await handle.db.select().from(reminders);
  assert.deepEqual([ended?.runs, ended?.active], [1, false], "the next run, past until, ends it");
});

test("a one-shot fires once as a plain reminder message, whatever the agent did since", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const requests: DwarChatRequest[] = [];
  const runtime = yieldingRuntime(handle.db, config, (request) => requests.push(structuredClone(request)));
  const { ctx } = await busyAgent(runtime, agentId);
  const set = await executeTool(ctx, toolCall("set_reminder", { at: new Date(Date.now() + 3_600_000).toISOString(), note: "call mom" }));
  assert.equal(set.isError, false, set.content);
  assert.equal("job" in JSON.parse(set.content), false);

  requests.length = 0;
  await runtime.scheduler.tick(new Date(Date.now() + 7_200_000));
  await runtime.waitUntilIdle();
  assert.equal((await handle.db.select().from(reminders)).length, 0, "it fires once");
  assert.match(turnTexts(requests[0]!).at(-1)!, /^\[Reminder · [^\]]+\]\ncall mom$/);
});

test("GET /agents/:id/reminders lists one-shots and cadences next run first, and DELETE /reminders/:id cancels as Ankur", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const runtime = yieldingRuntime(handle.db, config);
  const app = await buildApp(config, { db: handle.db, sql: handle.sql, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas: mockNas(), runtime });
  const { ctx } = await busyAgent(runtime, agentId);
  const cadence = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { title: "Weekly", every: { days: ["sun"], at: "13:00" }, note: "Do it." }))).content);
  const once = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { in: "2h", note: "check back" }))).content);

  const list = (await app.inject({ method: "GET", url: `/agents/${agentId}/reminders` })).json();
  assert.deepEqual(list.reminders.map((row: { id: string }) => row.id), [once.id, cadence.id], "next run first");
  const [first, second] = list.reminders;
  assert.deepEqual(Object.keys(first).sort(), ["active", "agent_id", "created_at", "id", "last_run_at", "next_run_at", "note", "recurrence", "runs", "title"]);
  assert.deepEqual([first.title, first.note, first.recurrence, first.last_run_at, first.active], [null, "check back", null, null, true]);
  assert.deepEqual(second.recurrence, { kind: "weekly", at_local: ["13:00"], days: ["sun"], every_minutes: null, max_runs: null, until: null });

  assert.equal((await app.inject({ method: "DELETE", url: `/reminders/${cadence.id}` })).json().reminder_id, cadence.id);
  assert.equal((await app.inject({ method: "DELETE", url: `/reminders/${once.id}` })).json().reminder_id, once.id);
  assert.equal((await app.inject({ method: "DELETE", url: `/reminders/${once.id}` })).statusCode, 404);
  assert.equal((await handle.db.select().from(reminders)).length, 0);
  await runtime.waitUntilIdle();
  await app.close();
});
