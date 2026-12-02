import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { eq, isNull } from "drizzle-orm";
import { migrate } from "../src/db/migrate.js";
import { agentLogs, agents, messages, runs } from "../src/db/schema.js";
import { EventBus } from "../src/runtime/events.js";
import { recoverInterruptedRuns } from "../src/runtime/recovery.js";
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

/** seedRun writes a run left open by a restart, started `secondsAgo` before now. */
async function seedRun(agentId: string, secondsAgo: number, openedBy: string | null = null): Promise<string> {
  const id = randomUUID();
  await handle.db.insert(runs).values({ id, agentId, openedByMessageId: openedBy, startedAt: new Date(Date.now() - secondsAgo * 1000) });
  return id;
}

/** seedLog writes one audit row of run `runId` `secondsAgo` before now. */
async function seedLog(agentId: string, runId: string, event: LogEvent, payload: Record<string, unknown>, secondsAgo: number): Promise<void> {
  await handle.db.insert(agentLogs).values({ id: randomUUID(), agentId, runId, event, payload, createdAt: new Date(Date.now() - secondsAgo * 1000) });
}

test("boot recovery closes open runs, tells an agent cut recently mid-step where it stopped, queues a run that had not stepped again, and leaves stale, finished and retired ones alone", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const cutId = await insertAgent(handle.db, { id: "recovery-cut", systemPrompt: "cut" });
  const waitingId = await insertAgent(handle.db, { id: "recovery-waiting", systemPrompt: "waiting" });
  const doneId = await insertAgent(handle.db, { id: "recovery-done", systemPrompt: "done" });
  const retiredId = await insertAgent(handle.db, { id: "recovery-retired", systemPrompt: "retired" });
  const staleId = await insertAgent(handle.db, { id: "recovery-stale", systemPrompt: "stale" });
  await handle.db.update(agents).set({ active: false }).where(eq(agents.id, retiredId));

  const cutRun = await seedRun(cutId, 60);
  await seedLog(cutId, cutRun, "response", { content: [{ type: "tool_use", id: "c1", name: "browser_click", input: { ref: "e1" } }] }, 56);
  const staleRun = await seedRun(staleId, 3_600);
  await seedLog(staleId, staleRun, "response", { content: [{ type: "tool_use", id: "s1", name: "browser_navigate", input: {} }] }, 3_590);
  const opener = randomUUID();
  await handle.db.insert(messages).values({ id: opener, fromAgentId: null, toAgentId: waitingId, content: "hello?" });
  await seedRun(waitingId, 30, opener);
  const doneRun = await seedRun(doneId, 20);
  await handle.db.update(runs).set({ endedAt: new Date() }).where(eq(runs.id, doneRun));
  await seedRun(retiredId, 10);

  const woken: [string, string | null][] = [];
  const deps = {
    db: handle.db,
    transcript: new TranscriptStore(),
    events: new EventBus(silentLog),
    enqueue: (agentId: string, openedBy: string | null) => {
      woken.push([agentId, openedBy]);
      return randomUUID();
    },
    preempt: () => {},
    runOf: () => null,
    log: silentLog,
    recoveryWindowMinutes: 10,
  };
  await recoverInterruptedRuns(deps);

  const open = await handle.db.select().from(runs).where(isNull(runs.endedAt));
  assert.equal(open.length, 0);
  const closed = await handle.db.select().from(runs).where(eq(runs.id, cutRun));
  assert.equal(closed[0]?.error, "interrupted by a hath restart");
  const notices = await handle.db.select().from(messages).where(eq(messages.toAgentId, cutId));
  assert.equal(notices.length, 1);
  assert.deepEqual([notices[0]?.kind, notices[0]?.fromAgentId], ["notice", cutId], "the notice is the agent's own, from hath");
  assert.match(notices[0]!.content, /^Hath restarted during your run/);
  assert.match(notices[0]!.content, /started browser_click .* may or may not have run/);
  assert.deepEqual(woken.filter(([id]) => id !== cutId), [[waitingId, opener]], "only the run that had not stepped is queued again");
  assert.equal((await handle.db.select().from(messages).where(eq(messages.toAgentId, staleId))).length, 0);

  await recoverInterruptedRuns(deps);
  assert.equal((await handle.db.select().from(messages).where(eq(messages.toAgentId, cutId))).length, 1, "a second boot finds nothing open");
});
