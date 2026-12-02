import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { migrate } from "../src/db/migrate.js";
import { reminders } from "../src/db/schema.js";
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

test("cancel_reminder ends one by id or title, a family by prefix, only the caller's own, and set_reminder with the title sets it again", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const otherId = await insertAgent(handle.db, { id: "other-agent", systemPrompt: "agent" });
  const runtime = yieldingRuntime(handle.db, config);
  const ctx = runtime.toolContext(agentId);
  for (const time of ["08:15", "11:30", "14:30"]) {
    await executeTool(ctx, toolCall("set_reminder", { title: `x-post-${time.replace(":", "")}`, every: { at: time }, note: `Post the ${time} item.` }));
  }
  await executeTool(ctx, toolCall("set_reminder", { title: "once", in: "1h", note: "x" }));
  const untitled = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { in: "2h", note: "y" }))).content);

  const foreign = await executeTool(runtime.toolContext(otherId), toolCall("cancel_reminder", { title: "once" }));
  assert.deepEqual([foreign.isError, foreign.audit.code], [true, "reminder_not_found"], "not another's");
  const two = await executeTool(ctx, toolCall("cancel_reminder", { title: "once", id: untitled.id }));
  assert.deepEqual([two.isError, two.audit.code], [true, "invalid_request"], "exactly one selector");

  assert.equal(JSON.parse((await executeTool(ctx, toolCall("cancel_reminder", { title_prefix: "x-post-" }))).content).cancelled.length, 3);
  assert.equal((await executeTool(ctx, toolCall("cancel_reminder", { title: "once" }))).isError, false);
  assert.equal((await executeTool(ctx, toolCall("cancel_reminder", { id: untitled.id }))).isError, false);
  const rows = await handle.db.select().from(reminders).where(eq(reminders.agentId, agentId));
  assert.equal(rows.length, 3, "a cancelled one-shot is gone, a cancelled cadence stays inactive");
  assert.ok(rows.every((row) => !row.active));

  const revived = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { title: "x-post-0815" }))).content);
  assert.equal(revived.changed, true);
  const [back] = await handle.db.select().from(reminders).where(eq(reminders.title, "x-post-0815"));
  assert.equal(back?.active, true, "set_reminder with its title sets it again");
  assert.ok(back!.nextRunAt.getTime() > Date.now());
  await runtime.waitUntilIdle();
});
