import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { writeAgentLog } from "../src/db/logs.js";
import { agentLogs, messages } from "../src/db/schema.js";
import { HathError } from "../src/errors.js";
import { deliverAgentMessage } from "../src/runtime/deliver.js";
import { createRuntime } from "../src/runtime/engine.js";
import { EventBus, type RuntimeEvent } from "../src/runtime/events.js";
import { executeTool } from "../src/runtime/tools.js";
import { TranscriptStore } from "../src/runtime/transcript.js";
import { SEND_MESSAGE } from "../src/types/domain.js";
import {
  
  insertAgent,
  mockDwar,
  mockGhar,
  mockNas,
  mockYaad,
  openTestDb,
  resetRuntime,
  silentLog,
  testConfig,
} from "./helpers.js";

const config = testConfig();
const handle = await openTestDb();

before(async () => {
  await migrate(config);
  await resetRuntime(handle.sql, handle.db, config);
});

after(async () => {
  await handle.close();
});

test("EventBus.subscribe receives emitted events; unsubscribe stops delivery", () => {
  const bus = new EventBus(silentLog);
  const agentId = randomUUID();
  const seen: RuntimeEvent[] = [];
  const unsubscribe = bus.subscribe((event) => {
    seen.push(event);
  });
  bus.emit({
    type: "agent_modified",
    icon: "star",
    agent_id: agentId,
    name: "alpha",
    active: true,
    at: new Date().toISOString(),
  });
  assert.equal(seen.length, 1);
  unsubscribe();
  bus.emit({
    type: "agent_modified",
    icon: "star",
    agent_id: agentId,
    name: "alpha",
    active: false,
    at: new Date().toISOString(),
  });
  assert.equal(seen.length, 1);
});

test("a throwing listener is logged and does not block others or the emitter", () => {
  const errors: Array<{ obj: unknown; msg?: string }> = [];
  const bus = new EventBus({
    ...silentLog,
    error: (obj, msg) => {
      errors.push(msg === undefined ? { obj } : { obj, msg });
    },
  });
  const seen: RuntimeEvent[] = [];
  bus.subscribe(() => {
    throw new Error("subscriber blew up");
  });
  bus.subscribe((event) => {
    seen.push(event);
  });
  assert.doesNotThrow(() => {
    bus.emit({
      type: "run_started",
      agent_id: randomUUID(),
      run_id: randomUUID(),
      at: new Date().toISOString(),
    });
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.type, "run_started");
  assert.deepEqual(errors, [
    {
      obj: { event: "run_started", error: "subscriber blew up" },
      msg: "runtime event listener failed",
    },
  ]);
});

test("POST /messages emits a message event", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const workerId = await insertAgent(handle.db, {
    name: "thread",
    systemPrompt: "do the job",
  });
  const runtime = createRuntime({
    db: handle.db,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(), nas: mockNas(),
    config,
    log: silentLog,
  });
  const seen: RuntimeEvent[] = [];
  runtime.events.subscribe((event) => {
    if (event.type === "message") {
      seen.push(event);
    }
  });
  const app = await buildApp(config, {
    db: handle.db,
    sql: handle.sql,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(), nas: mockNas(),
    runtime,
  });
  const res = await app.inject({
    method: "POST",
    url: "/messages",
    payload: { to_agent_id: workerId, content: "hello events" },
  });
  assert.equal(res.statusCode, 201);
  assert.equal(seen.length, 1);
  const event = seen[0];
  assert.ok(event && event.type === "message");
  assert.equal(event.agent_id, workerId);
  assert.equal(event.from_agent_id, null);
  assert.equal(event.to_agent_id, workerId);
  assert.equal(event.content, "hello events");
  await runtime.waitUntilIdle();
  await app.close();
});

test("GET /health includes started_at for live-transcript alignment", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const app = await buildApp(config, {
    db: handle.db,
    sql: handle.sql,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(),
    nas: mockNas(),
  });
  const res = await app.inject({ method: "GET", url: "/health" });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { status?: string; started_at?: string };
  assert.equal(body.status, "ok");
  assert.equal(typeof body.started_at, "string");
  assert.ok(body.started_at && !Number.isNaN(Date.parse(body.started_at)));
  await app.close();
});

test("send emits message with agent_id set to the recipient", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const callerId = await insertAgent(handle.db, {
    name: "dispatcher",
    systemPrompt: "dispatch",
  });
  const targetId = await insertAgent(handle.db, {
    name: "dispatch-target",
    systemPrompt: "target",
  });
  const runtime = createRuntime({
    db: handle.db,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(), nas: mockNas(),
    config,
    log: silentLog,
  });
  const seen: RuntimeEvent[] = [];
  runtime.events.subscribe((event) => {
    if (event.type === "message") {
      seen.push(event);
    }
  });
  const result = await executeTool(runtime.toolContext(callerId), {
    type: "tool_use",
    id: "d-evt",
    name: SEND_MESSAGE,
    input: { to: targetId, content: "ping" },
  });
  assert.equal(result.isError, false);
  assert.equal(seen.length, 1);
  const event = seen[0];
  assert.ok(event && event.type === "message");
  assert.equal(event.agent_id, targetId);
  assert.equal(event.from_agent_id, callerId);
  assert.equal(event.to_agent_id, targetId);
  await runtime.waitUntilIdle();
});

test("deliverAgentMessage of a reminder firing opens a run and stamps the message with it", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const fromId = await insertAgent(handle.db, {
    name: "from",
    systemPrompt: "from",
  });
  const toId = await insertAgent(handle.db, {
    name: "deliver-extra-target",
    systemPrompt: "target",
  });
  const transcript = new TranscriptStore();
  const events = new EventBus(silentLog);
  const seen: RuntimeEvent[] = [];
  events.subscribe((event) => {
    if (event.type === "message") {
      seen.push(event);
    }
  });
  const enqueued: Array<{ agentId: string; openedBy: string | null }> = [];
  const runId = randomUUID();

  const beforeLen = transcript.inboundAfter(toId, 0).length;
  const row = await deliverAgentMessage(
    {
      db: handle.db,
      transcript,
      events,
      enqueue: (agentId, openedBy) => {
        enqueued.push({ agentId, openedBy });
        return runId;
      },
      preempt: () => {},
      runOf: () => null,
    },
    {
      fromAgentId: toId,
      toAgentId: toId,
      content: "scheduled ping",
      reminder: { title: "Ping" },
    },
  );

  assert.equal(transcript.inboundAfter(toId, 0).length, beforeLen + 1);
  assert.equal(seen.length, 1);
  assert.deepEqual(enqueued, [{ agentId: toId, openedBy: row.id }]);
  const [stored] = await handle.db.select().from(messages).where(eq(messages.id, row.id!));
  assert.deepEqual([stored?.runId, stored?.kind, stored?.reminderTitle], [runId, "reminder", "Ping"]);
  assert.deepEqual([(seen[0] as { kind?: string }).kind], ["reminder"]);
  const logs = await handle.db.select().from(agentLogs);
  assert.equal(logs.length, 0);
});

test("run_ended is emitted as failed when the run throws", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const workerId = await insertAgent(handle.db, {
    name: "thread",
    systemPrompt: "do the job",
  });
  const dwar = mockDwar({
    agent: async () => {
      throw new Error("dwar exploded");
    },
  });
  const runtime = createRuntime({
    db: handle.db,
    dwar,
    yaad: mockYaad(),
    ghar: mockGhar(), nas: mockNas(),
    config,
    log: silentLog,
  });
  const finished: RuntimeEvent[] = [];
  runtime.events.subscribe((event) => {
    if (event.type === "run_ended") {
      finished.push(event);
    }
  });
  runtime.enqueue(workerId, null);
  await runtime.waitUntilIdle();
  assert.equal(finished.length, 1);
  if (finished[0]?.type === "run_ended") {
    assert.deepEqual([finished[0].agent_id, finished[0].outcome], [workerId, "failed"]);
  }
});

test("GET /agents includes running and it flips true while the agent has a run in progress", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const workerId = await insertAgent(handle.db, {
    name: "thread",
    systemPrompt: "do the job",
  });
  let release: () => void = () => undefined;
  const runtime = createRuntime({
    db: handle.db,
    dwar: mockDwar({
      agent: () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ provider: "anthropic", content: [{ type: "tool_use", id: "y", name: "yield", input: {} }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
        }),
    }),
    yaad: mockYaad(),
    ghar: mockGhar(), nas: mockNas(),
    config,
    log: silentLog,
  });
  const app = await buildApp(config, {
    db: handle.db,
    sql: handle.sql,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(), nas: mockNas(),
    runtime,
  });

  const idle = await app.inject({ method: "GET", url: "/agents" });
  assert.equal(idle.statusCode, 200);
  const idleBody = idle.json() as {
    agents: Array<{ id: string; running: { working: boolean } }>;
  };
  const idleAgent = idleBody.agents.find((agent) => agent.id === workerId);
  assert.ok(idleAgent);
  assert.deepEqual(idleAgent.running, { working: false, waiting_on: null });

  runtime.enqueue(workerId, null);
  const held = await app.inject({ method: "GET", url: "/agents" });
  assert.equal(held.statusCode, 200);
  const heldBody = held.json() as {
    agents: Array<{ id: string; running: { working: boolean; waiting_on: unknown } }>;
  };
  const heldAgent = heldBody.agents.find((agent) => agent.id === workerId);
  assert.ok(heldAgent);
  assert.deepEqual(heldAgent.running, { working: true, waiting_on: null });
  for (let i = 0; i < 100; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  release();
  await runtime.waitUntilIdle();

  await app.close();
});

test("GET /agents shows the helper tasks an agent owns, read from Nas, and steering one announces the change", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const workerId = await insertAgent(handle.db, { name: "thread", systemPrompt: "do the job" });
  const nas = mockNas({});
  const runtime = createRuntime({
    db: handle.db,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(),
    nas,
    config,
    log: silentLog,
  });
  const app = await buildApp(config, {
    db: handle.db,
    sql: handle.sql,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(),
    nas,
    runtime,
  });
  const sessionsOf = async () =>
    (
      (await app.inject({ method: "GET", url: "/agents" })).json() as {
        agents: Array<{ id: string; sessions: { tasks: Array<{ id: string; kind: string; purpose: string }> } }>;
      }
    ).agents.find((agent) => agent.id === workerId)!.sessions;
  assert.deepEqual(await sessionsOf(), { tasks: [] });

  const changes: string[] = [];
  runtime.events.subscribe((event) => changes.push(event.type));
  const steered = await executeTool(runtime.toolContext(workerId), {
    type: "tool_use",
    id: "sb1",
    name: "steer_browser",
    input: { message: "open the portal" },
  });
  assert.equal(steered.isError, false, steered.content);
  assert.ok(changes.includes("sessions_changed"));
  const live = await sessionsOf();
  assert.equal(live.tasks.length, 1);
  assert.equal(live.tasks[0]?.id, "task/browser/1");
  assert.equal(live.tasks[0]?.kind, "browser");
  assert.equal(live.tasks[0]?.purpose, "open the portal");

  nas.tasks.clear();
  assert.deepEqual(await sessionsOf(), { tasks: [] }, "a task Nas forgot is gone at once");
  await app.close();
});

test("GET /agents lists multiple top-level workers without conflict", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const firstId = await insertAgent(handle.db, {
    name: "first",
    systemPrompt: "first job",
  });
  const secondId = await insertAgent(handle.db, {
    name: "second",
    systemPrompt: "second job",
  });
  let release: () => void = () => undefined;
  const runtime = createRuntime({
    db: handle.db,
    dwar: mockDwar({
      agent: () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ provider: "anthropic", content: [{ type: "tool_use", id: "y", name: "yield", input: {} }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
        }),
    }),
    yaad: mockYaad(),
    ghar: mockGhar(), nas: mockNas(),
    config,
    log: silentLog,
  });
  const app = await buildApp(config, {
    db: handle.db,
    sql: handle.sql,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(), nas: mockNas(),
    runtime,
  });

  const res = await app.inject({ method: "GET", url: "/agents" });
  assert.equal(res.statusCode, 200);
  const body = res.json() as {
    agents: Array<{ id: string; parent_agent_id: string | null }>;
  };
  const ids = new Set(body.agents.map((agent) => agent.id));
  assert.ok(ids.has(firstId));
  assert.ok(ids.has(secondId));
  const listed = body.agents.filter((agent) => agent.id === firstId || agent.id === secondId);
  assert.equal(listed.length, 2);
  assert.ok(listed.every((agent) => agent.parent_agent_id === null));

  await app.close();
});

test("GET /agents/:id carries no tool list, since no tool is granted per agent", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const workerId = await insertAgent(handle.db, {
    name: "thread",
    systemPrompt: "do the job",
  });
  let release: () => void = () => undefined;
  const runtime = createRuntime({
    db: handle.db,
    dwar: mockDwar({
      agent: () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ provider: "anthropic", content: [{ type: "tool_use", id: "y", name: "yield", input: {} }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
        }),
    }),
    yaad: mockYaad(),
    ghar: mockGhar(), nas: mockNas(),
    config,
    log: silentLog,
  });
  const app = await buildApp(config, {
    db: handle.db,
    sql: handle.sql,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(), nas: mockNas(),
    runtime,
  });
  const res = await app.inject({ method: "GET", url: `/agents/${workerId}` });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { running: { working: boolean } };
  assert.ok(body.running);
  assert.equal("tools" in body, false);
  await app.close();
});

test("GET /logs returns across agents; event filters; limit above cap is 422", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const workerId = await insertAgent(handle.db, {
    name: "log-worker",
    systemPrompt: "logs",
  });
  const otherId = await insertAgent(handle.db, {
    name: "log-other",
    systemPrompt: "other",
  });
  await writeAgentLog(handle.db, {
    agentId: workerId,
    event: "tool_result",
    payload: { note: "from-worker" },
  });
  await writeAgentLog(handle.db, {
    agentId: otherId,
    event: "response",
    payload: { note: "from-other" },
  });
  await writeAgentLog(handle.db, {
    agentId: otherId,
    event: "tool_result",
    payload: { note: "other-result" },
  });

  let release: () => void = () => undefined;
  const runtime = createRuntime({
    db: handle.db,
    dwar: mockDwar({
      agent: () =>
        new Promise((resolve) => {
          release = () =>
            resolve({ provider: "anthropic", content: [{ type: "tool_use", id: "y", name: "yield", input: {} }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
        }),
    }),
    yaad: mockYaad(),
    ghar: mockGhar(), nas: mockNas(),
    config,
    log: silentLog,
  });
  const app = await buildApp(config, {
    db: handle.db,
    sql: handle.sql,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(), nas: mockNas(),
    runtime,
  });

  const all = await app.inject({ method: "GET", url: "/logs" });
  assert.equal(all.statusCode, 200);
  const allBody = all.json() as { logs: Array<{ agent_id: string; event: string }> };
  const agentIds = new Set(allBody.logs.map((log) => log.agent_id));
  assert.ok(agentIds.has(workerId));
  assert.ok(agentIds.has(otherId));

  const filtered = await app.inject({ method: "GET", url: "/logs?event=tool_result" });
  assert.equal(filtered.statusCode, 200);
  const filteredBody = filtered.json() as { logs: Array<{ event: string }> };
  assert.ok(filteredBody.logs.length >= 2);
  assert.ok(filteredBody.logs.every((log) => log.event === "tool_result"));

  const capped = await app.inject({ method: "GET", url: "/logs?limit=201" });
  assert.equal(capped.statusCode, 422);

  await app.close();
});

test("work_changed goes out when an agent's work ends, and a failed run's block reads failed", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const workerId = await insertAgent(handle.db, { id: "work-signal", systemPrompt: "do the job" });
  const runtime = createRuntime({
    db: handle.db,
    dwar: mockDwar({
      agent: async () => {
        throw new Error("dwar exploded");
      },
    }),
    yaad: mockYaad(),
    ghar: mockGhar(),
    nas: mockNas(),
    config,
    log: silentLog,
  });
  const changed: RuntimeEvent[] = [];
  runtime.events.subscribe((event) => {
    if (event.type === "work_changed") {
      changed.push(event);
    }
  });
  runtime.enqueue(workerId, null);
  await runtime.waitUntilIdle();
  assert.equal(changed.length, 1, "the idle event goes out at once and drops the pending one");
  assert.deepEqual(Object.keys(changed[0]!).sort(), ["agent_id", "at", "type"]);
  assert.equal((changed[0] as { agent_id: string }).agent_id, workerId);
  const app = await buildApp(config, { db: handle.db, sql: handle.sql, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas: mockNas(), runtime });
  try {
    const thread = (await app.inject({ method: "GET", url: `/agents/${workerId}/thread` })).json() as {
      items: Array<{ type: string; failed?: boolean; running?: boolean }>;
    };
    assert.deepEqual(thread.items.map((item) => [item.type, item.failed, item.running]), [["work", true, false]]);
  } finally {
    await app.close();
  }
});
