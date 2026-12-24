import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { writeAgentLog } from "../src/db/logs.js";
import { insertMessage, insertUtterance } from "../src/db/messages.js";
import { migrate } from "../src/db/migrate.js";
import { agentLogs } from "../src/db/schema.js";
import { HathError } from "../src/errors.js";
import { createRuntime } from "../src/runtime/engine.js";
import { executeTool } from "../src/runtime/tools.js";
import type { NasClient } from "../src/nas/client.js";
import type { HelperLogEntry } from "../src/types/domain.js";
import { insertAgent, mockDwar, mockGhar, mockNas, mockYaad, openTestDb, resetRuntime, silentLog, testConfig } from "./helpers.js";

const config = testConfig();
const handle = await openTestDb();

before(async () => {
  await migrate(config);
  await resetRuntime(handle.sql, handle.db, config);
});

after(async () => {
  await handle.close();
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 8));

async function appWith(nas: NasClient = mockNas()) {
  const runtime = createRuntime({ db: handle.db, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas, config, log: silentLog });
  const app = await buildApp(config, { db: handle.db, sql: handle.sql, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas, runtime });
  return { app, runtime };
}

test("GET /agents/:id/logs/:log_id returns the raw row, and 404 log_not_found for another agent's", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const owner = await insertAgent(handle.db, { id: "log-owner", systemPrompt: "owns" });
  const other = await insertAgent(handle.db, { id: "log-other", systemPrompt: "other" });
  await writeAgentLog(handle.db, { agentId: owner, event: "tool_result", payload: { tool_use_id: "t", name: "read_file", content: "whole", is_error: false } });
  const [row] = await handle.db.select().from(agentLogs).where(eq(agentLogs.agentId, owner));
  const { app } = await appWith();
  try {
    const found = await app.inject({ method: "GET", url: `/agents/${owner}/logs/${row!.id}` });
    assert.equal(found.statusCode, 200, found.body);
    const { log } = found.json() as { log: { id: string; event: string; payload: { content: string } } };
    assert.deepEqual([log.id, log.event, log.payload.content], [row!.id, "tool_result", "whole"]);
    assert.equal("run_id" in log, false, "log rows carry no run");
    const missing = await app.inject({ method: "GET", url: `/agents/${other}/logs/${row!.id}` });
    assert.equal(missing.statusCode, 404);
    assert.equal((missing.json() as { error: { type: string } }).error.type, "log_not_found");
  } finally {
    await app.close();
  }
});

test("POST /agents/:id/sessions/:task_id/halt halts an owned task and refuses another agent's", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "halt-owner", systemPrompt: "owns" });
  const nas = mockNas();
  const mine = await nas.startTask("terminal", { agent_id: agentId, message: "fill the form" });
  const browserRun = await nas.steerBrowser({ agent_id: agentId, message: "read it" });
  const theirs = await nas.startTask("terminal", { agent_id: "someone-else", message: "build" });
  const { app } = await appWith(nas);
  try {
    const halted = await app.inject({ method: "POST", url: `/agents/${agentId}/sessions/${encodeURIComponent(mine.task)}/halt` });
    assert.equal(halted.statusCode, 200, halted.body);
    const { task } = halted.json() as { task: { id: string; status: string; purpose: string } };
    assert.deepEqual([task.id, task.status, task.purpose], [mine.task, "stopped", "fill the form"]);
    assert.deepEqual(nas.haltTaskCalls, [{ kind: "terminal", id: mine.id }]);

    const run = await app.inject({ method: "POST", url: `/agents/${agentId}/sessions/${encodeURIComponent(browserRun.task)}/halt` });
    assert.equal(run.statusCode, 200, run.body);
    assert.equal((run.json() as { task: { status: string } }).task.status, "finished");
    assert.deepEqual(nas.interruptCalls, ["task/browser/2"], "a browser run is interrupted, never halted");
    assert.equal(nas.haltTaskCalls.length, 1);

    const foreign = await app.inject({ method: "POST", url: `/agents/${agentId}/sessions/${encodeURIComponent(theirs.task)}/halt` });
    assert.equal(foreign.statusCode, 404);
    assert.equal((foreign.json() as { error: { type: string } }).error.type, "task_not_found");
    assert.equal(nas.haltTaskCalls.length, 1);

    const malformed = await app.inject({ method: "POST", url: `/agents/${agentId}/sessions/${encodeURIComponent("task/browser")}/halt` });
    assert.equal(malformed.statusCode, 422);
  } finally {
    await app.close();
  }
});

test("a halt Nas refuses maps to stable codes: 404 task_not_found, 409 task_conflict, 5xx stays nas", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "halt-errors", systemPrompt: "owns" });
  const base = mockNas();
  const started = await base.startTask("terminal", { agent_id: agentId, message: "work" });
  const run = await base.steerBrowser({ agent_id: agentId, message: "work" });
  const refusing = (error: HathError): NasClient => ({ ...base, haltTask: async () => { throw error; }, interruptTask: async () => { throw error; } });
  const cases: Array<[HathError, number, string]> = [
    [new HathError(404, "not_found", "gone"), 404, "task_not_found"],
    [new HathError(409, "conflict", "busy"), 409, "task_conflict"],
    [new HathError(502, "nas", "Nas failed: boom"), 502, "nas"],
  ];
  for (const [error, status, type] of cases) {
    const { app } = await appWith(refusing(error));
    try {
      const res = await app.inject({ method: "POST", url: `/agents/${agentId}/sessions/${encodeURIComponent(started.task)}/halt` });
      assert.equal(res.statusCode, status, res.body);
      assert.equal((res.json() as { error: { type: string } }).error.type, type);
      const interrupted = await app.inject({ method: "POST", url: `/agents/${agentId}/sessions/${encodeURIComponent(run.task)}/halt` });
      assert.equal(interrupted.statusCode, status, interrupted.body);
      assert.equal((interrupted.json() as { error: { type: string } }).error.type, type);
    } finally {
      await app.close();
    }
  }
});

const logAt = "2026-11-09T10:00:00Z";
const steerEntry = (seq: number, from: string, agent: string): HelperLogEntry => ({ seq, at: logAt, agent, type: "steer", from, message: "go", held: false, start: true });
const stateEntry = (seq: number, agent: string): HelperLogEntry => ({ seq, at: logAt, agent, type: "state", status: "idle", reason: "done" });
const logUrl = (agentId: string, task: string, query = "") => `/agents/${agentId}/sessions/${encodeURIComponent(task)}/log${query}`;

test("GET /agents/:id/sessions/:task_id/log passes a live owned task's log through and pages it", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "log-owner", systemPrompt: "owns" });
  const nas = mockNas();
  const mine = await nas.startTask("browser", { agent_id: agentId, message: "fill the form" });
  const theirs = await nas.startTask("terminal", { agent_id: "someone-else", message: "build" });
  nas.taskLogs.set(mine.task, [steerEntry(1, agentId, agentId), stateEntry(2, agentId), stateEntry(3, agentId)]);
  nas.taskLogs.set(theirs.task, [steerEntry(1, "someone-else", "someone-else")]);
  const { app } = await appWith(nas);
  try {
    const first = await app.inject({ method: "GET", url: logUrl(agentId, mine.task, "?limit=2") });
    assert.equal(first.statusCode, 200, first.body);
    const page = first.json() as { task: string; entries: HelperLogEntry[]; next_seq: number | null };
    assert.equal(page.task, mine.task);
    assert.deepEqual(page.entries.map((entry) => entry.seq), [1, 2]);
    assert.equal(page.next_seq, 2);

    const second = await app.inject({ method: "GET", url: logUrl(agentId, mine.task, "?after_seq=2") });
    assert.deepEqual(second.json(), { task: mine.task, entries: [stateEntry(3, agentId)], next_seq: null });
    assert.deepEqual(nas.getTaskLogCalls.at(-1), { kind: "browser", id: mine.id, afterSeq: 2, limit: 200 });

    const foreign = await app.inject({ method: "GET", url: logUrl(agentId, theirs.task) });
    assert.equal(foreign.statusCode, 404);
    assert.equal((foreign.json() as { error: { type: string } }).error.type, "task_not_found");

    for (const query of ["?limit=1001", "?limit=0", "?after_seq=-1", "?after_seq=x", "?extra=1"]) {
      const bad = await app.inject({ method: "GET", url: logUrl(agentId, mine.task, query) });
      assert.equal(bad.statusCode, 422, query);
    }
    const malformed = await app.inject({ method: "GET", url: logUrl(agentId, "task/browser") });
    assert.equal(malformed.statusCode, 422);
  } finally {
    await app.close();
  }
});

test("a forgotten task's log is readable only by an agent named in its first page", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const steerer = await insertAgent(handle.db, { id: "log-steerer", systemPrompt: "steers" });
  const worker = await insertAgent(handle.db, { id: "log-worker", systemPrompt: "works" });
  const stranger = await insertAgent(handle.db, { id: "log-stranger", systemPrompt: "nosy" });
  const nas = mockNas();
  const task = "task/browser/99";
  nas.taskLogs.set(task, [steerEntry(1, steerer, worker), stateEntry(2, worker), stateEntry(3, worker)]);
  const { app } = await appWith(nas);
  try {
    for (const allowed of [steerer, worker]) {
      const res = await app.inject({ method: "GET", url: logUrl(allowed, task, "?after_seq=1") });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual((res.json() as { entries: HelperLogEntry[] }).entries.map((entry) => entry.seq), [2, 3]);
    }
    const denied = await app.inject({ method: "GET", url: logUrl(stranger, task) });
    assert.equal(denied.statusCode, 404);
    assert.equal((denied.json() as { error: { type: string } }).error.type, "task_not_found");
    const deniedLater = await app.inject({ method: "GET", url: logUrl(stranger, task, "?after_seq=1") });
    assert.equal(deniedLater.statusCode, 404);

    const none = await app.inject({ method: "GET", url: logUrl(worker, "task/browser/100") });
    assert.equal(none.statusCode, 404);
    assert.equal((none.json() as { error: { type: string } }).error.type, "task_not_found");
  } finally {
    await app.close();
  }
});

test("a log read Nas refuses maps to stable codes: 404 task_not_found, 422 invalid_request, 5xx stays nas", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "log-errors", systemPrompt: "owns" });
  const base = mockNas();
  const started = await base.startTask("browser", { agent_id: agentId, message: "work" });
  const refusing = (error: HathError): NasClient => ({ ...base, getTaskLog: async () => { throw error; } });
  const cases: Array<[HathError, number, string]> = [
    [new HathError(404, "not_found", "no log"), 404, "task_not_found"],
    [new HathError(422, "invalid_request", "bad after_seq"), 422, "invalid_request"],
    [new HathError(502, "nas", "Nas failed: boom"), 502, "nas"],
  ];
  for (const [error, status, type] of cases) {
    const { app } = await appWith(refusing(error));
    try {
      const res = await app.inject({ method: "GET", url: logUrl(agentId, started.task) });
      assert.equal(res.statusCode, status, res.body);
      assert.equal((res.json() as { error: { type: string } }).error.type, type);
    } finally {
      await app.close();
    }
  }
});

test("get_messages reads a conversation newest first, searches text, pages, and keeps utterances for the router", async (t) => {
  await resetRuntime(handle.sql, handle.db, config);
  const me = await insertAgent(handle.db, { id: "msg-reader", systemPrompt: "reads" });
  const child = await insertAgent(handle.db, { id: "msg-child", systemPrompt: "child", parentAgentId: me });
  await insertAgent(handle.db, { id: "msg-peer", systemPrompt: "peer" });
  const say = async (from: string | null, to: string | null, content: string) => {
    await insertMessage(handle.db, { fromAgentId: from, toAgentId: to, content });
    await tick();
  };
  await say("msg-peer", me, "the batch list is ready");
  await say(me, "msg-peer", "thanks, sending the batch");
  await say(null, me, "ankur here");
  await say(me, null, "reply to ankur");
  await say(child, me, "child report");
  await insertUtterance(handle.db, "router heard this");

  const { app, runtime } = await appWith();
  t.after(() => app.close());
  const read = async (callerId: string | null, input: Record<string, unknown>) => {
    const result = await executeTool(runtime.toolContext(callerId), { type: "tool_use", id: "gm", name: "get_messages", input });
    return { isError: result.isError, body: result.isError ? result.content : (JSON.parse(result.content) as { messages: Array<{ content: string; seq: number; content_chars: number }>; next_before: string | null }) };
  };

  const all = await read(me, {});
  assert.ok(typeof all.body !== "string");
  assert.deepEqual(all.body.messages.map((m) => m.content), ["child report", "reply to ankur", "ankur here", "thanks, sending the batch", "the batch list is ready"]);
  assert.equal(all.body.next_before, null);

  const peer = await read(me, { with: "msg-peer" });
  assert.deepEqual(typeof peer.body !== "string" && peer.body.messages.map((m) => m.content), ["thanks, sending the batch", "the batch list is ready"]);

  const ankur = await read(me, { with: "ankur" });
  assert.deepEqual(typeof ankur.body !== "string" && ankur.body.messages.map((m) => m.content), ["reply to ankur", "ankur here"]);

  const found = await read(me, { search: "BATCH" });
  assert.equal(typeof found.body !== "string" && found.body.messages.length, 2);

  const paged = await read(me, { limit: 2 });
  assert.ok(typeof paged.body !== "string" && paged.body.next_before !== null);
  const older = await read(me, { limit: 2, before: (paged.body as { next_before: string }).next_before });
  assert.deepEqual(typeof older.body !== "string" && older.body.messages.map((m) => m.content), ["ankur here", "thanks, sending the batch"]);

  const ofChild = await read(me, { agent_id: child });
  assert.equal(typeof ofChild.body !== "string" && ofChild.body.messages.length, 1);
  assert.equal((await read(child, { agent_id: me })).isError, false, "reading is free across the org");

  assert.equal((await read(me, { include_utterances: true })).isError, true);
  assert.equal((await read(null, {})).isError, true);
  const router = await read(null, { agent_id: me, include_utterances: true });
  assert.ok(typeof router.body !== "string");
  assert.ok(router.body.messages.some((m) => m.content === "router heard this"));
  const plain = await read(null, { agent_id: me });
  assert.ok(typeof plain.body !== "string" && !plain.body.messages.some((m) => m.content === "router heard this"));
});
