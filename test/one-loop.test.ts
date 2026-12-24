import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { agentActivity, agentLogs, agents, helperSteers, messages, reminders } from "../src/db/schema.js";
import { deliverAgentMessage, deliverUserMessage } from "../src/runtime/deliver.js";
import { createRuntime } from "../src/runtime/engine.js";
import { executeTool } from "../src/runtime/tools.js";
import type { DwarChatRequest } from "../src/types/domain.js";
import { insertAgent, mockDwar, mockGhar, mockNas, mockYaad, openTestDb, resetRuntime, silentLog, testConfig, yieldTurn } from "./helpers.js";

const config = testConfig();
const handle = await openTestDb();

before(async () => {
  await migrate(config);
});

after(async () => {
  await handle.close();
});

function harness(agent?: (request: DwarChatRequest, signal?: AbortSignal) => ReturnType<typeof yieldTurn> | Promise<ReturnType<typeof yieldTurn>>) {
  const nas = mockNas({});
  const yaad = mockYaad();
  const dwar = mockDwar(agent === undefined ? {} : { agent });
  const runtime = createRuntime({ db: handle.db, dwar, yaad, ghar: mockGhar(), nas, config, log: silentLog });
  return { nas, yaad, dwar, runtime };
}

const call = (id: string, name: string, input: unknown) => ({ type: "tool_use" as const, id, name, input });

/** Delivery that runs no agent, so a test sets the scene without a wake racing it. */
function quiet(runtime: ReturnType<typeof harness>["runtime"]) {
  return { ...runtime.deliver, enqueue: () => {}, preempt: () => {} };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i += 1) {
    await sleep(10);
  }
  assert.ok(check(), "the condition came true within two seconds");
}

test("stopping an agent halts every working helper it steered, drops its watch, keeps its reminders and records it; the route returns the stop's shape", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "stopped-agent", systemPrompt: "agent" });
  const { runtime, nas } = harness();
  const ctx = runtime.toolContext(agentId);
  await executeTool(ctx, call("s1", "steer_terminal", { message: "reboot it" }));
  await executeTool(ctx, call("s2", "steer_browser", { message: "read it" }));
  assert.equal(nas.tasks.get("task/browser/2")?.status, "working");
  await executeTool(ctx, call("r1", "set_reminder", { in: "1h", note: "check back" }));
  const app = await buildApp(config, { db: handle.db, sql: handle.sql, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas, runtime });
  try {
    const res = await app.inject({ method: "POST", url: `/agents/${agentId}/stop` });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { stopped_tasks: ["task/terminal/1", "task/browser/2"], halt_failed: [] });
  } finally {
    await app.close();
  }
  assert.deepEqual(nas.haltTaskCalls, [{ kind: "terminal", id: "1" }], "the terminal task is halted after its interrupt");
  assert.deepEqual(nas.interruptCalls.sort(), ["task/browser/2", "task/terminal/1"], "every working helper is interrupted, whatever its kind; the terminal task is then halted");
  assert.equal((await handle.db.select().from(helperSteers).where(eq(helperSteers.agentId, agentId))).length, 0, "its steers are forgotten, so the late reports do not wake the stopped agent");
  assert.equal((await handle.db.select().from(reminders).where(eq(reminders.agentId, agentId))).length, 1, "reminders are untouched");
  const [row] = await handle.db.select().from(agentActivity).where(and(eq(agentActivity.agentId, agentId), eq(agentActivity.kind, "stop")));
  assert.deepEqual([row?.subject, row?.digest], [agentId, "stopped by ankur"]);
  await runtime.waitUntilIdle();
});

test("a stop drops the passes already queued for the agent, and something new starts it again", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "held-agent", systemPrompt: "agent" });
  let calls = 0;
  const { runtime, dwar } = harness((_request, signal) => {
    calls += 1;
    return calls === 1
      ? new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("request cancelled")), { once: true });
        })
      : yieldTurn();
  });
  await deliverUserMessage(runtime.deliver, agentId, "start");
  await until(() => dwar.agentCalls.length === 1);
  const queued = await deliverAgentMessage(quiet(runtime), { fromAgentId: agentId, toAgentId: agentId, content: "queued", report: "tool_result" });
  runtime.enqueue(agentId, queued.seq);
  await runtime.stop(agentId, "ankur");
  await runtime.waitUntilIdle();
  assert.equal(dwar.agentCalls.length, 1, "nothing queued before the stop runs");
  const [agent] = await handle.db.select({ handledSeq: agents.handledSeq }).from(agents).where(eq(agents.id, agentId));
  assert.equal(agent?.handledSeq, queued.seq, "what the stop dropped counts as handled, so a restart does not replay it");

  await deliverUserMessage(runtime.deliver, agentId, "go again");
  await runtime.waitUntilIdle();
  assert.equal(dwar.agentCalls.length, 2);
});

test("stop_task halts one helper task and records the stop", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "stop-task-agent", systemPrompt: "agent" });
  const { runtime, nas } = harness();
  const ctx = runtime.toolContext(agentId);
  await executeTool(ctx, call("s1", "steer_terminal", { message: "log in" }));

  const stopped = await executeTool(ctx, call("st1", "stop_task", { id: "task/terminal/1" }));
  assert.equal(stopped.isError, false, stopped.content);
  assert.deepEqual(JSON.parse(stopped.content), { stopped: "task/terminal/1", status: "stopped" });
  assert.deepEqual(nas.haltTaskCalls, [{ kind: "terminal", id: "1" }]);
  const [row] = await handle.db.select().from(agentActivity).where(and(eq(agentActivity.agentId, agentId), eq(agentActivity.kind, "stop")));
  assert.equal(row?.subject, "task/terminal/1");
  assert.equal((await executeTool(ctx, call("st2", "stop_task", { id: "browser/1" }))).isError, true);
});

test("a message from Ankur cancels the model call in flight and is read first; one from an agent does not", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "preempted-agent", systemPrompt: "agent" });
  const peerId = await insertAgent(handle.db, { id: "preempt-peer", systemPrompt: "peer" });
  let calls = 0;
  const { runtime, dwar } = harness((_request, signal) => {
    calls += 1;
    return calls === 1
      ? new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("request cancelled")), { once: true });
        })
      : yieldTurn();
  });

  await deliverUserMessage(runtime.deliver, agentId, "what is due tonight?");
  await until(() => dwar.agentCalls.length === 1);

  await deliverAgentMessage(runtime.deliver, { fromAgentId: peerId, toAgentId: agentId, content: "fyi from a colleague" });
  await sleep(100);
  assert.equal(dwar.agentCalls.length, 1, "an agent's message leaves the call alone");

  await deliverUserMessage(runtime.deliver, agentId, "only the exams");
  await runtime.waitUntilIdle();
  assert.ok(dwar.agentCalls.length >= 2);
  const second = dwar.agentCalls[1]!.messages.map((message) => JSON.stringify(message));
  assert.match(second.at(-1)!, /only the exams/);
  assert.match(second.at(-2)!, /fyi from a colleague/, "each arrival is its own turn, in the order it came");
  const aborted = (await handle.db.select().from(agentLogs).where(eq(agentLogs.agentId, agentId))).filter((row) => row.payload.aborted === true);
  assert.equal(aborted.length, 1);
});

test("new work continues the one transcript: earlier steps replay settled, thinking left out, and the new message comes last", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "continuing-agent", systemPrompt: "agent" });
  const { runtime, dwar } = harness();
  const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 };
  await handle.db.insert(agentLogs).values([
    {
      id: randomUUID(),
      agentId,
      event: "response",
      payload: {
        provider: "anthropic",
        stop_reason: "tool_use",
        usage,
        content: [
          { type: "thinking", thinking: "private working out", signature: "sig" },
          { type: "tool_use", id: "rc1", name: "recall_memory", input: { relevant_on: "2026-11-14" } },
        ],
      },
      createdAt: new Date(Date.now() - 60_000),
    },
    {
      id: randomUUID(),
      agentId,
      event: "tool_result",
      payload: { tool_use_id: "rc1", name: "recall_memory", content: "due tonight: CSE 300 quiz at 11:59 PM", is_error: false },
      createdAt: new Date(Date.now() - 59_000),
    },
  ]);

  await deliverUserMessage(runtime.deliver, agentId, "anything else?");
  await runtime.waitUntilIdle();

  const sent = dwar.agentCalls[0]!.messages;
  const first = JSON.stringify(sent);
  assert.match(first, /"id":"rc1"/);
  assert.match(first, /due tonight: CSE 300 quiz at 11:59 PM/);
  assert.ok(!first.includes("private working out"));
  assert.match(JSON.stringify(sent.at(-1)), /anything else\?/);
  assert.ok(!first.includes("cache_breakpoint"), "no message mark: Dwar's five-minute entry on the newest message is the only one");
});

test("ingest_memory sends Ankur's messages the caller's work has not yet handled as source_text, and none once they are handled", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "source-agent", systemPrompt: "agent" });
  const peerId = await insertAgent(handle.db, { id: "source-peer", systemPrompt: "peer" });
  const { runtime, yaad } = harness();
  const inWork = quiet(runtime);
  await deliverUserMessage(inWork, agentId, "HW3 is due Nov 11");
  const last = await deliverUserMessage(inWork, agentId, "I turned it in already");
  await deliverAgentMessage(inWork, { fromAgentId: peerId, toAgentId: agentId, content: "not his words" });

  await executeTool(runtime.toolContext(agentId), call("i1", "ingest_memory", { text: "HW3 done." }));
  assert.equal(yaad.ingestCalls[0]?.source_text, "HW3 is due Nov 11\n\nI turned it in already");

  await handle.db.update(agents).set({ handledSeq: last.seq }).where(eq(agents.id, agentId));
  await executeTool(runtime.toolContext(agentId), call("i2", "ingest_memory", { text: "A plain fact." }));
  assert.equal("source_text" in yaad.ingestCalls[1]!, false);
});

test("two messages from Ankur at once join one stretch of work, which handles both", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "racing-agent", systemPrompt: "agent" });
  const { runtime } = harness();

  await Promise.all([deliverUserMessage(runtime.deliver, agentId, "one"), deliverUserMessage(runtime.deliver, agentId, "two")]);
  await runtime.waitUntilIdle();

  const sent = await handle.db.select().from(messages).where(eq(messages.toAgentId, agentId));
  const [agent] = await handle.db.select({ handledSeq: agents.handledSeq }).from(agents).where(eq(agents.id, agentId));
  assert.equal(agent?.handledSeq, Math.max(...sent.map((row) => row.seq)));
});
