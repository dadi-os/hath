import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { migrate } from "../src/db/migrate.js";
import { executeTool } from "../src/runtime/tools.js";
import { insertAgent, openTestDb, resetRuntime, testConfig } from "./helpers.js";
import { toolCall, yieldingRuntime } from "./reminder-helpers.js";

const config = testConfig();
const handle = await openTestDb();

before(async () => {
  await migrate(config);
});

after(async () => {
  await handle.close();
});

test("list_reminders shows an agent's reminders soonest first, another's on request, and ended cadences only when asked", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const readerId = await insertAgent(handle.db, { id: "reader-agent", systemPrompt: "agent" });
  const runtime = yieldingRuntime(handle.db, config);
  const ctx = runtime.toolContext(agentId);
  await executeTool(ctx, toolCall("set_reminder", { title: "Weekly", every: { days: ["sun"], at: "13:00" }, note: "Do it." }));
  await executeTool(ctx, toolCall("set_reminder", { in: "1h", note: "check back" }));
  const old = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { title: "Old", every: { at: "07:00" }, note: "Retired duty." }))).content);
  await executeTool(ctx, toolCall("cancel_reminder", { id: old.id }));

  const own = JSON.parse((await executeTool(ctx, toolCall("list_reminders", {}))).content);
  assert.deepEqual(own.reminders.map((row: { note: string }) => row.note), ["check back", "Do it."], "active ones, soonest first");
  assert.deepEqual(Object.keys(own.reminders[0]).sort(), ["cadence", "id", "last_run", "next_run", "next_run_at", "note", "runs", "title"]);
  const read = JSON.parse((await executeTool(runtime.toolContext(readerId), toolCall("list_reminders", { agent_id: agentId, include_ended: true }))).content);
  assert.equal(read.agent_id, agentId);
  const seen = read.reminders.map((row: { note: string; next_run: string }) => `${row.note}${row.next_run === "ended" ? " (ended)" : ""}`).sort();
  assert.deepEqual(seen, ["Do it.", "Retired duty. (ended)", "check back"]);
  assert.equal((await executeTool(ctx, toolCall("list_reminders", { action: "list" }))).isError, true, "a parameter it does not take is refused");
  await runtime.waitUntilIdle();
});
