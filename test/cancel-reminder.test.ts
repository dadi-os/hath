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

test("cancel_reminder ends one by id, only the caller's own, and set_reminder with the id sets a cadence again", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "reminder-agent", systemPrompt: "agent" });
  const otherId = await insertAgent(handle.db, { id: "other-agent", systemPrompt: "agent" });
  const runtime = yieldingRuntime(handle.db, config);
  const ctx = runtime.toolContext(agentId);
  const posts: string[] = [];
  for (const time of ["08:15", "11:30", "14:30"]) {
    const set = await executeTool(ctx, toolCall("set_reminder", { title: "X posts", every: { at: time }, note: `Post the ${time} item.` }));
    posts.push(JSON.parse(set.content).id);
  }
  const once = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { title: "Once", in: "1h", note: "x" }))).content);

  const foreign = await executeTool(runtime.toolContext(otherId), toolCall("cancel_reminder", { id: once.id }));
  assert.deepEqual([foreign.isError, foreign.audit.code], [true, "reminder_not_found"], "not another's");
  const byTitle = await executeTool(ctx, toolCall("cancel_reminder", { title: "Once" }));
  assert.equal(byTitle.isError, true, "a title no longer addresses a reminder");

  for (const id of posts) {
    assert.equal(JSON.parse((await executeTool(ctx, toolCall("cancel_reminder", { id }))).content).cancelled[0].id, id);
  }
  assert.equal((await executeTool(ctx, toolCall("cancel_reminder", { id: once.id }))).isError, false);
  assert.equal((await executeTool(ctx, toolCall("cancel_reminder", { id: once.id }))).audit.code, "reminder_not_found");
  const rows = await handle.db.select().from(reminders).where(eq(reminders.agentId, agentId));
  assert.equal(rows.length, 3, "a cancelled one-shot is gone, a cancelled cadence stays inactive");
  assert.ok(rows.every((row) => !row.active));

  const revived = JSON.parse((await executeTool(ctx, toolCall("set_reminder", { id: posts[0] }))).content);
  assert.equal(revived.changed, true);
  const [back] = await handle.db.select().from(reminders).where(eq(reminders.id, posts[0]!));
  assert.equal(back?.active, true, "set_reminder with its id sets it again");
  assert.ok(back!.nextRunAt.getTime() > Date.now());
  await runtime.waitUntilIdle();
});
