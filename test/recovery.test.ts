import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { migrate } from "../src/db/migrate.js";
import { agentLogs, agents, messages } from "../src/db/schema.js";
import { EventBus } from "../src/runtime/events.js";
import { recoverInterruptedWork } from "../src/runtime/recovery.js";
import { TranscriptStore } from "../src/runtime/transcript.js";
import type { LogEvent } from "../src/types/domain.js";
import { insertAgent, openTestDb, resetRuntime, silentLog, testConfig } from "./helpers.js";

const config = testConfig();
const handle = await openTestDb();

before(async () => {
  await migrate(config);
});

after(async () => {
  await handle.close();
});

/** seedMessage writes a message from Ankur to the agent `secondsAgo` before now and returns its seq. */
async function seedMessage(agentId: string, secondsAgo: number): Promise<number> {
  const [row] = await handle.db
    .insert(messages)
    .values({ id: randomUUID(), fromAgentId: null, toAgentId: agentId, content: "hello?", createdAt: new Date(Date.now() - secondsAgo * 1000) })
    .returning({ seq: messages.seq });
  return row!.seq;
}

/** seedLog writes one audit row `secondsAgo` before now. */
async function seedLog(agentId: string, event: LogEvent, payload: Record<string, unknown>, secondsAgo: number): Promise<void> {
  await handle.db.insert(agentLogs).values({ id: randomUUID(), agentId, event, payload, createdAt: new Date(Date.now() - secondsAgo * 1000) });
}

const handledSeq = async (agentId: string) =>
  (await handle.db.select({ seq: agents.handledSeq }).from(agents).where(eq(agents.id, agentId)))[0]!.seq;

test("boot recovery finds unhandled messages: it tells an agent cut recently mid-step where it stopped, queues one that had not stepped again, records cut work as failed, and leaves stale, handled and retired ones quiet", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const cutId = await insertAgent(handle.db, { id: "recovery-cut", systemPrompt: "cut" });
  const waitingId = await insertAgent(handle.db, { id: "recovery-waiting", systemPrompt: "waiting" });
  const doneId = await insertAgent(handle.db, { id: "recovery-done", systemPrompt: "done" });
  const retiredId = await insertAgent(handle.db, { id: "recovery-retired", systemPrompt: "retired" });
  const staleId = await insertAgent(handle.db, { id: "recovery-stale", systemPrompt: "stale" });
  await handle.db.update(agents).set({ active: false }).where(eq(agents.id, retiredId));

  const cutSeq = await seedMessage(cutId, 60);
  await seedLog(cutId, "response", { content: [{ type: "tool_use", id: "c1", name: "browser_click", input: { ref: "e1" } }] }, 56);
  const staleSeq = await seedMessage(staleId, 3_600);
  await seedLog(staleId, "response", { content: [{ type: "tool_use", id: "s1", name: "browser_navigate", input: {} }] }, 3_590);
  const waitingSeq = await seedMessage(waitingId, 30);
  const doneSeq = await seedMessage(doneId, 20);
  await seedLog(doneId, "response", { content: [] }, 15);
  await handle.db.update(agents).set({ handledSeq: doneSeq }).where(eq(agents.id, doneId));
  const retiredSeq = await seedMessage(retiredId, 10);

  const woken: [string, number | null][] = [];
  const deps = {
    db: handle.db,
    transcript: new TranscriptStore(),
    events: new EventBus(silentLog),
    enqueue: (agentId: string, seq: number | null) => {
      woken.push([agentId, seq]);
    },
    preempt: () => {},
    log: silentLog,
    recoveryWindowMinutes: 10,
  };
  await recoverInterruptedWork(deps);

  const reports = await handle.db.select().from(messages).where(and(eq(messages.toAgentId, cutId), eq(messages.kind, "failure")));
  assert.equal(reports.length, 1);
  assert.deepEqual([reports[0]?.kind, reports[0]?.fromAgentId], ["failure", cutId], "the failure report is the agent's own, from hath");
  assert.match(reports[0]!.content, /^Hath restarted while you were working/);
  assert.match(reports[0]!.content, /started browser_click .* may or may not have run/);
  assert.deepEqual(woken.filter(([id]) => id !== cutId), [[waitingId, waitingSeq]], "only the work that had not stepped is queued again");
  assert.equal((await handle.db.select().from(messages).where(and(eq(messages.toAgentId, staleId), eq(messages.kind, "failure")))).length, 0);
  const failures = await handle.db.select({ agentId: agentLogs.agentId, payload: agentLogs.payload }).from(agentLogs).where(eq(agentLogs.event, "failure"));
  assert.deepEqual(
    failures.map((row) => row.agentId).sort(),
    [cutId, staleId].sort(),
    "cut work that had stepped is recorded as failed",
  );
  assert.deepEqual(failures[0]?.payload, { error: "interrupted by a hath restart" });
  assert.deepEqual(
    [await handledSeq(cutId), await handledSeq(staleId), await handledSeq(retiredId), await handledSeq(waitingId), await handledSeq(doneId)],
    [cutSeq, staleSeq, retiredSeq, 0, doneSeq],
    "the requeued work handles its own messages when it ends",
  );

  woken.length = 0;
  await recoverInterruptedWork(deps);
  assert.equal((await handle.db.select().from(messages).where(and(eq(messages.toAgentId, cutId), eq(messages.kind, "failure")))).length, 1, "a second boot sends no second report");
  assert.equal((await handle.db.select().from(agentLogs).where(eq(agentLogs.event, "failure"))).length, 2);
});
