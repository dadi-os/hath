import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { buildApp } from "../src/app.js";
import { insertMessage } from "../src/db/messages.js";
import { migrate } from "../src/db/migrate.js";
import { watches } from "../src/db/schema.js";
import { createRuntime } from "../src/runtime/engine.js";
import type { RuntimeEvent } from "../src/runtime/events.js";
import type { AgentPresence, AgentRecord, DwarChatResponse } from "../src/types/domain.js";
import { insertAgent, mockDwar, mockGhar, mockNas, mockYaad, openTestDb, resetRuntime, silentLog, testConfig, yieldTurn } from "./helpers.js";

const config = testConfig();
const handle = await openTestDb();

before(async () => {
  await migrate(config);
});

after(async () => {
  await handle.close();
});

async function appWith(dwar = mockDwar({}), nas = mockNas()) {
  const runtime = createRuntime({ db: handle.db, dwar, yaad: mockYaad(), ghar: mockGhar(), nas, config, log: silentLog });
  const app = await buildApp(config, { db: handle.db, sql: handle.sql, dwar, yaad: mockYaad(), ghar: mockGhar(), nas, runtime });
  return { app, runtime };
}

async function presences(app: Awaited<ReturnType<typeof appWith>>["app"]): Promise<Record<string, AgentPresence>> {
  const body = (await app.inject({ method: "GET", url: "/agents" })).json() as { agents: AgentRecord[] };
  return Object.fromEntries(body.agents.map((agent) => [agent.id, agent.presence]));
}

test("GET /agents carries presence: standing from the newest human-thread message, waiting with helper hosts, idle otherwise", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  for (const id of ["asks-ankur", "settled", "blocked-one", "waits", "rests"]) {
    await insertAgent(handle.db, { id, systemPrompt: id, icon: "star" });
  }
  const asked = await insertMessage(handle.db, { fromAgentId: "asks-ankur", toAgentId: null, content: "Which section are you in?", status: "needs_input" });
  await insertMessage(handle.db, { fromAgentId: "asks-ankur", toAgentId: null, content: "asks-ankur stopped before finishing", kind: "notice" });
  await insertMessage(handle.db, { fromAgentId: "asks-ankur", toAgentId: "settled", content: "agent chat is not Ankur's thread" });
  await insertMessage(handle.db, { fromAgentId: "settled", toAgentId: null, content: "Need your password reset", status: "needs_input" });
  await insertMessage(handle.db, { fromAgentId: null, toAgentId: "settled", content: "done, reset it" });
  await insertMessage(handle.db, { fromAgentId: "blocked-one", toAgentId: null, content: "x".repeat(1000), status: "blocked" });
  await handle.db.insert(watches).values({
    agentId: "waits",
    targets: ["task/browser/3f2a", "settled"],
    since: new Date("2026-11-29T17:55:00.000Z"),
    dueAt: new Date(Date.now() + 60_000),
  });
  const nas = mockNas();
  nas.tasks.set("task/browser/3f2a", {
    task: "task/browser/3f2a",
    kind: "browser",
    id: "3f2a",
    owner: "waits",
    steered_by: "waits",
    purpose: "read piazza",
    status: "working",
    state: "",
    active_url: "https://piazza.com/class/abc",
    created_at: new Date().toISOString(),
    last_activity: new Date().toISOString(),
  });
  const { app } = await appWith(mockDwar({}), nas);

  const all = await presences(app);
  assert.deepEqual(all["asks-ankur"]?.standing, { status: "needs_input", seq: asked.seq, content: "Which section are you in?", at: all["asks-ankur"]?.standing?.at });
  assert.equal(all["asks-ankur"]?.state, "idle");
  assert.equal(all.settled?.standing, null, "Ankur's newer message settles it");
  assert.equal(all["blocked-one"]?.standing?.status, "blocked");
  assert.equal(all["blocked-one"]?.standing?.content.length, 400);
  assert.deepEqual(all.waits, {
    state: "waiting",
    activity: "Waiting on a browser helper (piazza.com) and settled",
    waiting_on: [
      { kind: "helper", task: "task/browser/3f2a", helper: "browser", status: "working", host: "piazza.com" },
      { kind: "agent", agent_id: "settled" },
    ],
    standing: null,
    since: "2026-11-29T17:55:00.000Z",
  });
  assert.deepEqual(all.rests, { state: "idle", activity: null, waiting_on: [], standing: null, since: null });

  const detail = (await app.inject({ method: "GET", url: "/agents/waits" })).json() as AgentRecord;
  assert.equal(detail.presence.state, "waiting");
  await app.close();
});

test("a running agent is working with its step in flight, and agent_presence follows it", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "busy-reader", systemPrompt: "reads", icon: "book" });
  let release: (response: DwarChatResponse) => void = () => undefined;
  let calls = 0;
  const dwar = mockDwar({
    agent: () => {
      calls += 1;
      return calls === 1 ? new Promise<DwarChatResponse>((resolve) => (release = resolve)) : yieldTurn("y2");
    },
  });
  const { app, runtime } = await appWith(dwar);
  const sent: Extract<RuntimeEvent, { type: "agent_presence" }>[] = [];
  runtime.events.subscribe((event) => {
    if (event.type === "agent_presence" && event.agent_id === "busy-reader") {
      sent.push(event);
    }
  });

  runtime.enqueue("busy-reader", "test");
  for (let i = 0; i < 100 && calls === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const working = (await presences(app))["busy-reader"];
  assert.equal(working?.state, "working");
  assert.equal(working?.activity, "Thinking");
  assert.ok(working?.since !== null);

  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.deepEqual(sent.map((event) => [event.presence.state, event.presence.activity]), [["working", "Thinking"]]);

  release({
    provider: "anthropic",
    content: [{ type: "tool_use", id: "r1", name: "read_file", input: { path: "/var/home/dadi/notes.md" } }],
    stop_reason: "tool_use",
    usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  });
  await runtime.waitUntilIdle();
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(sent.at(-1)?.presence.state, "idle");
  assert.equal((await presences(app))["busy-reader"]?.state, "idle");
  await app.close();
});

test("a step's streamed thinking goes out as agent_thought and reads whole from the running wake, and the response row is written whole as before", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "thinker", systemPrompt: "thinks", icon: "brain" });
  let wakeId: string | null = null;
  let midStep: { in_flight: { step: number; thinking: string; started_at: string } | null } | undefined;
  const { app, runtime } = await appWith(
    mockDwar({
      agent: async (_request, _signal, hooks) => {
        wakeId = runtime.wakeOf("thinker");
        hooks?.onThinking("**Checking the syllabus**\n\n");
        hooks?.onThinking("The exam is on Friday.");
        await new Promise((resolve) => setTimeout(resolve, 50));
        midStep = (await app.inject({ method: "GET", url: `/agents/thinker/wakes/${wakeId}` })).json();
        return {
          provider: "anthropic",
          content: [
            { type: "thinking", thinking: "**Checking the syllabus**\n\nThe exam is on Friday.", signature: "sig" },
            { type: "tool_use", id: "y1", name: "yield", input: {} },
          ],
          stop_reason: "tool_use",
          usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        };
      },
    }),
  );
  const thoughts: Extract<RuntimeEvent, { type: "agent_thought" }>[] = [];
  runtime.events.subscribe((event) => {
    if (event.type === "agent_thought") {
      thoughts.push(event);
    }
  });

  runtime.enqueue("thinker", "test");
  await runtime.waitUntilIdle();

  assert.ok(wakeId !== null);
  assert.deepEqual(
    thoughts.map((event) => [event.agent_id, event.wake_id, event.step, event.seq, event.text, event.thinking]),
    [["thinker", wakeId, 1, 1, "**Checking the syllabus** The exam is on Friday.", "**Checking the syllabus**\n\nThe exam is on Friday."]],
    "deltas that arrive together go out as one thought: the tail on one line, and the whole text",
  );
  assert.equal(midStep?.in_flight?.step, 1);
  assert.equal(midStep?.in_flight?.thinking, "**Checking the syllabus**\n\nThe exam is on Friday.", "a running wake shows its step's whole thinking");
  const after = (await app.inject({ method: "GET", url: `/agents/thinker/wakes/${wakeId}` })).json() as { in_flight: unknown };
  assert.equal(after.in_flight, null, "an ended wake has nothing in flight");
  const logs = (await app.inject({ method: "GET", url: "/agents/thinker/logs?event=response" })).json() as { logs: { payload: { content: unknown[] } }[] };
  assert.deepEqual(logs.logs[0]?.payload.content[0], { type: "thinking", thinking: "**Checking the syllabus**\n\nThe exam is on Friday.", signature: "sig" });
  await app.close();
});
