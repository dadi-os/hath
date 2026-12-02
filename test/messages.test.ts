import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { hydrateTranscript, insertMessage, insertUtterance, listHumanMessages, listThreads } from "../src/db/messages.js";
import { agentLogs, agents, messages } from "../src/db/schema.js";
import { writeAgentLog } from "../src/db/logs.js";
import { arrivalsSince, assembleContext } from "../src/runtime/context.js";
import { deliverAgentMessage, deliverUserMessage } from "../src/runtime/deliver.js";
import { createRuntime } from "../src/runtime/engine.js";
import { EventBus } from "../src/runtime/events.js";
import { executeTool } from "../src/runtime/tools.js";
import { AGENT_MESSAGE_MAX_CHARS } from "../src/tools/shared.js";
import { TranscriptStore } from "../src/runtime/transcript.js";
import { ContextWindow } from "../src/runtime/window.js";
import {
  endTurn,
  
  insertAgent,
  mockDwar,
  mockGhar,
  mockNas,
  mockYaad,
  openTestDb,
  resetRuntime,
  roomyLimits,
  silentLog,
  testConfig,
  loopHooks,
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

function deliverDeps(transcript: TranscriptStore) {
  return {
    db: handle.db,
    transcript,
    events: new EventBus(silentLog),
    enqueue: () => randomUUID(),
    preempt: () => {},
    runOf: () => null,
  };
}

test("deliverUserMessage persists a messages row stamped with the run it opened and writes no log row", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, {
    name: "persist-worker",
    systemPrompt: "you persist",
  });
  const transcript = new TranscriptStore();
  const runId = randomUUID();
  let openedBy: string | null | undefined;
  const row = await deliverUserMessage(
    {
      ...deliverDeps(transcript),
      enqueue: (_agentId, given) => {
        openedBy = given;
        return runId;
      },
    },
    agentId,
    "hello durable",
  );
  assert.ok(row.id);
  assert.ok(row.seq > 0);
  const stored = await handle.db.select().from(messages).where(eq(messages.id, row.id!));
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.content, "hello durable");
  assert.equal(stored[0]?.fromAgentId, null);
  assert.equal(stored[0]?.toAgentId, agentId);
  assert.equal(stored[0]?.runId, runId);
  assert.equal(openedBy, row.id);
  assert.equal((await handle.db.select().from(agentLogs)).length, 0);
});

test("a message to Ankur is stamped with the sender's run in progress", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const fromId = await insertAgent(handle.db, { name: "reporting-agent", systemPrompt: "from" });
  const runId = randomUUID();
  const row = await deliverAgentMessage({ ...deliverDeps(new TranscriptStore()), runOf: () => runId }, { fromAgentId: fromId, toAgentId: null, content: "done" });
  const [stored] = await handle.db.select().from(messages).where(eq(messages.id, row.id!));
  assert.equal(stored?.runId, runId);
});

test("an utterance is stored apart from every conversation and never hydrates a transcript", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { name: "utterance-agent", systemPrompt: "agent" });
  await insertUtterance(handle.db, "tell utterance-agent hello");
  const [stored] = await handle.db.select().from(messages);
  assert.equal(stored?.kind, "utterance");
  assert.equal(stored?.fromAgentId, null);
  assert.equal(stored?.toAgentId, null);
  assert.deepEqual(await listHumanMessages(handle.db, agentId, { limit: 50 }), []);
  assert.deepEqual(await listThreads(handle.db), []);
  const transcript = new TranscriptStore();
  assert.equal(await hydrateTranscript(handle.db, transcript), 0);
});

test("messages arriving mid-run join the window after it, one turn each, and never rewrite earlier turns", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, {
    name: "arrival-worker",
    systemPrompt: "system",
  });
  const transcript = new TranscriptStore();
  const deps = deliverDeps(transcript);
  await deliverUserMessage(deps, agentId, "find Oliver Chen");

  const { runAgentLoop } = await import("../src/runtime/loop.js");
  const requests: { messages: unknown[] }[] = [];
  let turn = 0;
  await runAgentLoop({
    ...loopHooks(),
    agentId,
    window: Object.assign(new ContextWindow(roomyLimits), { loaded: true }),
    toolChoice: "auto",
    tagTurns: true,
    assemble: () => assembleContext({ db: handle.db, serviceRoot: config.serviceRoot, agentId }),
    arrivalsSince: (afterSeq) => arrivalsSince(transcript, agentId, afterSeq),
    call: async (request) => {
      requests.push(structuredClone(request));
      turn += 1;
      if (turn === 1) {
        await deliverUserMessage(deps, agentId, "status?");
        await deliverAgentMessage(deps, {
          fromAgentId: agentId,
          toAgentId: null,
          content: "on it",
        });
      }
      const name = turn < 3 ? "get_device" : "yield";
      return {
        provider: "anthropic" as const,
        content: [{ type: "tool_use" as const, id: `c${turn}`, name, input: {} }],
        stop_reason: "tool_use",
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      };
    },
    executeTool: async () => ({ content: "{}", isError: false, audit: {} }),
    logResponse: async () => {},
    logToolResult: async () => {},
  });

  assert.equal(requests.length, 3);
  const [first, second, third] = requests as { messages: { role: string; content: unknown }[] }[];
  assert.deepEqual(second!.messages.slice(0, first!.messages.length), first!.messages);
  assert.deepEqual(third!.messages.slice(0, second!.messages.length), second!.messages);
  const arrival = second!.messages.at(-1) as { role: string; content: unknown };
  assert.equal(arrival.role, "user");
  assert.ok(typeof arrival.content === "string");
  assert.ok(arrival.content.includes("status?"));
  assert.match(arrival.content, /^\[From: Ankur · [^\]]+\]\nstatus\?$/, "an arrival is labelled with who and when");
  assert.ok(!arrival.content.includes("on it"), "the agent's own send is no arrival");
  assert.ok(first!.messages.every((m) => !JSON.stringify(m).includes("status?")));
});

test("hydrateTranscript restores durable rows into TranscriptStore", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, {
    name: "hydrate-worker",
    systemPrompt: "system",
  });
  const first = new TranscriptStore();
  await deliverUserMessage(deliverDeps(first), agentId, "before restart");
  await deliverAgentMessage(deliverDeps(first), {
    fromAgentId: agentId,
    toAgentId: null,
    content: "reply before restart",
  });

  const second = new TranscriptStore();
  const loaded = await hydrateTranscript(handle.db, second);
  assert.equal(loaded, 2);
  const entries = second.inboundAfter(agentId, 0);
  assert.equal(entries.length, 1, "only what reached the agent is in its inbox");
  assert.equal(entries[0]?.content, "before restart");
});

test("GET /threads and GET /agents/:id/messages return human-thread history", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, {
    name: "api-worker",
    systemPrompt: "system",
  });
  const runtime = createRuntime({
    db: handle.db,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(),
    nas: mockNas(),
    config,
    log: silentLog,
  });
  const app = await buildApp(config, {
    db: handle.db,
    sql: handle.sql,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(),
    nas: mockNas(),
    runtime,
  });

  const post = await app.inject({
    method: "POST",
    url: "/messages",
    payload: { to_agent_id: agentId, content: "ping" },
  });
  assert.equal(post.statusCode, 201);
  const posted = post.json() as { seq: number };
  await deliverAgentMessage(
    {
      db: handle.db,
      transcript: runtime.transcript,
      events: runtime.events,
      enqueue: runtime.enqueue,
      preempt: runtime.deliver.preempt,
      runOf: runtime.runOf,
    },
    { fromAgentId: agentId, toAgentId: null, content: "pong" },
  );

  const threadsRes = await app.inject({ method: "GET", url: "/threads" });
  assert.equal(threadsRes.statusCode, 200);
  const threadsBody = threadsRes.json() as {
    threads: Array<{
      agent_id: string;
      agent_name: string;
      last_message: string;
      from_user: boolean;
    }>;
  };
  const thread = threadsBody.threads.find((t) => t.agent_id === agentId);
  assert.ok(thread);
  assert.equal(thread.agent_name, "api-worker");
  assert.equal(thread.last_message, "pong");
  assert.equal(thread.from_user, false);

  const msgsRes = await app.inject({
    method: "GET",
    url: `/agents/${agentId}/messages`,
  });
  assert.equal(msgsRes.statusCode, 200);
  const msgsBody = msgsRes.json() as {
    messages: Array<{ content: string; seq: number }>;
  };
  assert.equal(msgsBody.messages.length, 2);
  assert.equal(msgsBody.messages[0]?.content, "ping");
  assert.equal(msgsBody.messages[1]?.content, "pong");

  const sinceRes = await app.inject({
    method: "GET",
    url: `/agents/${agentId}/messages?since_seq=${posted.seq}`,
  });
  assert.equal(sinceRes.statusCode, 200);
  const sinceBody = sinceRes.json() as { messages: Array<{ content: string }> };
  assert.equal(sinceBody.messages.length, 1);
  assert.equal(sinceBody.messages[0]?.content, "pong");

  await app.close();
});

test("listThreads helpers match HTTP shape; agent↔agent excluded from human thread", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const a = await insertAgent(handle.db, {
    name: "alpha",
    systemPrompt: "a",
  });
  const b = await insertAgent(handle.db, {
    name: "beta",
    systemPrompt: "b",
  });
  const transcript = new TranscriptStore();
  const deps = deliverDeps(transcript);
  await deliverUserMessage(deps, a, "hi alpha");
  await deliverAgentMessage(deps, {
    fromAgentId: a,
    toAgentId: b,
    content: "secret agent chat",
  });

  const threads = await listThreads(handle.db);
  assert.equal(threads.length, 1);
  assert.equal(threads[0]?.agent_id, a);

  const human = await listHumanMessages(handle.db, a, { limit: 50 });
  assert.equal(human.length, 1);
  assert.equal(human[0]?.content, "hi alpha");

  await handle.db.update(agents).set({ active: false }).where(eq(agents.id, a));
  assert.deepEqual(await listThreads(handle.db), []);
  assert.equal((await listHumanMessages(handle.db, a, { limit: 50 })).length, 1);
});

test("listHumanMessages without since_seq returns the newest rows oldest first", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const a = await insertAgent(handle.db, {
    name: "alpha",
    systemPrompt: "a",
  });
  const deps = deliverDeps(new TranscriptStore());
  for (const n of [1, 2, 3, 4, 5]) {
    await deliverUserMessage(deps, a, `m${n}`);
  }

  const latest = await listHumanMessages(handle.db, a, { limit: 3 });
  assert.deepEqual(latest.map((m) => m.content), ["m3", "m4", "m5"]);

  const all = await listHumanMessages(handle.db, a, { limit: 50 });
  const forward = await listHumanMessages(handle.db, a, { sinceSeq: all[0]!.seq, limit: 2 });
  assert.deepEqual(forward.map((m) => m.content), ["m2", "m3"]);
});

test("an agent's system is the shared block, byte-identical for every agent, then its own block", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const parentId = await insertAgent(handle.db, { id: "routing-parent", systemPrompt: "parent charter" });
  const childId = await insertAgent(handle.db, { id: "routing-child", systemPrompt: "child charter", parentAgentId: parentId });
  await insertAgent(handle.db, { id: "routing-worker-1", systemPrompt: "one job", parentAgentId: childId });
  const contextOf = (agentId: string) =>
    assembleContext({ db: handle.db, serviceRoot: config.serviceRoot, agentId });
  const childCtx = await contextOf(childId);
  const parentCtx = await contextOf(parentId);

  assert.ok(Array.isArray(childCtx.system) && Array.isArray(parentCtx.system));
  const [childShared, childOwn] = childCtx.system;
  const [parentShared, parentOwn] = parentCtx.system;
  assert.equal(childShared?.text, parentShared?.text, "the shared block is the same bytes for every agent");
  assert.equal(childShared?.cache, true);
  assert.equal(childOwn?.cache, true);
  assert.equal(childCtx.system.length, 2);

  const prompt = (name: string) => readFileSync(join(config.serviceRoot, "prompts", name), "utf8").trim();
  assert.ok(childShared!.text.startsWith(`${prompt("system.md")}\n\n${prompt("agent.md")}\n\nAgent directory: `));
  assert.match(childShared!.text, /- routing-child\n {2}\(no description yet\) child charter\n- routing-parent\n {2}\(no description yet\) parent charter\n- routing-worker-1\n/);
  assert.doesNotMatch(childShared!.text, /your child|your parent/);
  assert.equal(childOwn?.text, "You are `routing-child`.\n\nchild charter");
  assert.equal(parentOwn?.text, "You are `routing-parent`.\n\nparent charter");
});

test("child may still message and send to the user", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const parentId = await insertAgent(handle.db, {
    id: "msg-parent",
    systemPrompt: "parent",
  });
  const childId = await insertAgent(handle.db, {
    id: "msg-child",
    systemPrompt: "child",
    parentAgentId: parentId,
  });
  const runtime = createRuntime({
    db: handle.db,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(),
    nas: mockNas(),
    config,
    log: silentLog,
  });

  const send = await executeTool(runtime.toolContext(childId), {
    type: "tool_use",
    id: "child-send-user",
    name: "send_message",
    input: { to: "ankur", content: "status for Ankur" },
  });
  assert.equal(send.isError, false);

  const dispatch = await executeTool(runtime.toolContext(childId), {
    type: "tool_use",
    id: "child-dispatch-user",
    name: "send_message",
    input: { to: "ankur", content: "hello Ankur" },
  });
  assert.equal(dispatch.isError, false);

  const toParent = await executeTool(runtime.toolContext(childId), {
    type: "tool_use",
    id: "child-dispatch-parent",
    name: "send_message",
    input: { to: parentId, content: "blocked on login" },
  });
  assert.equal(toParent.isError, false);

  const rootSend = await executeTool(runtime.toolContext(parentId), {
    type: "tool_use",
    id: "root-send-user",
    name: "send_message",
    input: { to: "ankur", content: "report to Ankur" },
  });
  assert.equal(rootSend.isError, false);
  await runtime.waitUntilIdle();
});

test("an agent-to-agent message past the cap is rejected and stores nothing; the same text to Ankur goes whole", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const senderId = await insertAgent(handle.db, { id: "cap-sender", systemPrompt: "sender" });
  const peerId = await insertAgent(handle.db, { id: "cap-peer", systemPrompt: "peer" });
  const nas = mockNas();
  const runtime = createRuntime({
    db: handle.db,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(),
    nas,
    config,
    log: silentLog,
  });
  const dump = "grep hit\n".repeat(AGENT_MESSAGE_MAX_CHARS / 9 + 1);

  const toPeer = await executeTool(runtime.toolContext(senderId), {
    type: "tool_use",
    id: "cap-dispatch-peer",
    name: "send_message",
    input: { to: peerId, content: dump },
  });
  assert.equal(toPeer.isError, true);
  assert.match(toPeer.content, /^message_too_long: .*file in the folder it is about/);
  const stored = await handle.db.select().from(messages).where(eq(messages.toAgentId, peerId));
  assert.equal(stored.length, 0);
  assert.equal(nas.uploadFileCalls.length, 0);

  const toAnkur = await executeTool(runtime.toolContext(senderId), {
    type: "tool_use",
    id: "cap-dispatch-ankur",
    name: "send_message",
    input: { to: "ankur", content: dump },
  });
  assert.equal(toAnkur.isError, false);
  await runtime.waitUntilIdle();
});

test("messaging a retired agent is a retired error on every path and stores nothing", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const senderId = await insertAgent(handle.db, { id: "msg-sender", systemPrompt: "sender" });
  const retiredId = await insertAgent(handle.db, { id: "msg-retired", systemPrompt: "retired" });
  await handle.db.update(agents).set({ active: false }).where(eq(agents.id, retiredId));
  const runtime = createRuntime({
    db: handle.db,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(),
    nas: mockNas(),
    config,
    log: silentLog,
  });
  const app = await buildApp(config, {
    db: handle.db,
    sql: handle.sql,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(),
    nas: mockNas(),
    runtime,
  });

  const posted = await app.inject({
    method: "POST",
    url: "/messages",
    payload: { to_agent_id: retiredId, content: "are you there?" },
  });
  assert.equal(posted.statusCode, 409);
  assert.equal((posted.json() as { error: { type: string } }).error.type, "retired");

  const send = await executeTool(runtime.toolContext(senderId), {
    type: "tool_use",
    id: "send-retired",
    name: "send_message",
    input: { to: retiredId, content: "ask it something" },
  });
  assert.equal(send.isError, true);
  assert.equal(send.content, `retired: agent ${retiredId} is retired`);

  const dispatch = await executeTool(runtime.toolContext(senderId), {
    type: "tool_use",
    id: "dispatch-retired",
    name: "send_message",
    input: { to: retiredId, content: "hello?" },
  });
  assert.equal(dispatch.isError, true);
  assert.equal(dispatch.content, `retired: agent ${retiredId} is retired`);

  const stored = await handle.db.select().from(messages).where(eq(messages.toAgentId, retiredId));
  assert.equal(stored.length, 0);
  await runtime.waitUntilIdle();
  await app.close();
});


test("POST /messages refuses the removed attachments field and an empty content with 422 invalid_request", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { name: "uploads", systemPrompt: "system" });
  const runtime = createRuntime({ db: handle.db, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas: mockNas(), config, log: silentLog });
  const app = await buildApp(config, { db: handle.db, sql: handle.sql, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas: mockNas(), runtime });
  const file = { media_type: "application/pdf", filename: "cv.pdf", data: Buffer.from("x").toString("base64") };

  for (const payload of [{ to_agent_id: agentId, content: "my cv", attachments: [file] }, { to_agent_id: agentId, content: " " }]) {
    const res = await app.inject({ method: "POST", url: "/messages", payload });
    assert.equal(res.statusCode, 422, res.body);
    assert.equal((res.json() as { error: { type: string } }).error.type, "invalid_request");
  }
  const [stored] = await handle.db.select().from(messages).where(eq(messages.toAgentId, agentId));
  assert.equal(stored, undefined);
  await runtime.waitUntilIdle();
  await app.close();
});

test("POST /agents/:id/read marks a thread read across devices and /threads counts what is left", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { name: "reader", systemPrompt: "system" });
  const runtime = createRuntime({
    db: handle.db,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(),
    nas: mockNas(),
    config,
    log: silentLog,
  });
  const app = await buildApp(config, {
    db: handle.db,
    sql: handle.sql,
    dwar: mockDwar({}),
    yaad: mockYaad(),
    ghar: mockGhar(),
    nas: mockNas(),
    runtime,
  });
  const deps = {
    db: handle.db,
    transcript: runtime.transcript,
    events: runtime.events,
    enqueue: runtime.enqueue,
    preempt: runtime.deliver.preempt,
    runOf: runtime.runOf,
  };
  await deliverUserMessage(deps, agentId, "ping");
  const first = await deliverAgentMessage(deps, { fromAgentId: agentId, toAgentId: null, content: "one" });
  const second = await deliverAgentMessage(deps, { fromAgentId: agentId, toAgentId: null, content: "two" });
  await insertMessage(handle.db, {
    fromAgentId: agentId,
    toAgentId: null,
    content: "run failed",
    kind: "notice",
  });

  type Thread = { agent_id: string; unread: number; read_seq: number | null };
  const thread = async (): Promise<Thread | undefined> => {
    const res = await app.inject({ method: "GET", url: "/threads" });
    assert.equal(res.statusCode, 200);
    return (res.json() as { threads: Thread[] }).threads.find((t) => t.agent_id === agentId);
  };
  const before = await thread();
  assert.equal(before?.unread, 2);
  assert.equal(before?.read_seq, null);

  const seen: unknown[] = [];
  const unsubscribe = runtime.events.subscribe((event) => {
    if (event.type === "thread_read") seen.push(event);
  });
  const read = await app.inject({ method: "POST", url: `/agents/${agentId}/read`, payload: { seq: first.seq } });
  assert.equal(read.statusCode, 200);
  assert.deepEqual(read.json(), { agent_id: agentId, read_seq: first.seq, unread: 1 });
  assert.equal(seen.length, 1);
  assert.equal((await thread())?.unread, 1);

  const back = await app.inject({ method: "POST", url: `/agents/${agentId}/read`, payload: { seq: 1 } });
  assert.equal(back.statusCode, 200);
  assert.equal((back.json() as { read_seq: number }).read_seq, first.seq);

  const all = await app.inject({ method: "POST", url: `/agents/${agentId}/read`, payload: { seq: second.seq } });
  assert.deepEqual(all.json(), { agent_id: agentId, read_seq: second.seq, unread: 0 });
  assert.equal((await thread())?.read_seq, second.seq);

  const past = await app.inject({ method: "POST", url: `/agents/${agentId}/read`, payload: { seq: second.seq + 1000 } });
  assert.equal(past.statusCode, 422);
  const unknown = await app.inject({ method: "POST", url: "/agents/no-such-agent/read", payload: { seq: 1 } });
  assert.equal(unknown.statusCode, 404);

  unsubscribe();
  await app.close();
});
