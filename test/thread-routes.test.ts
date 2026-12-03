import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { agentLogs, messages, runs } from "../src/db/schema.js";
import { createRuntime } from "../src/runtime/engine.js";
import { TOOL_RESULT_MAX_CHARS } from "../src/serialize.js";
import { encodeCursor } from "../src/timeline.js";
import type { ThreadItem, WorkEntry, WorkItem } from "../src/types/domain.js";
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

async function appWith() {
  const nas = mockNas();
  const runtime = createRuntime({ db: handle.db, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas, config, log: silentLog });
  return buildApp(config, { db: handle.db, sql: handle.sql, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas, runtime });
}

/** A fixed past moment plus `seconds`. */
const at = (seconds: number) => new Date(Date.parse("2026-11-20T10:00:00Z") + seconds * 1000);

async function message(args: { from: string | null; to: string | null; content: string; seconds: number; kind?: "message" | "notice" | "reminder" }) {
  const [row] = await handle.db
    .insert(messages)
    .values({
      id: randomUUID(),
      fromAgentId: args.from,
      toAgentId: args.to,
      content: args.content,
      kind: args.kind ?? "message",
      createdAt: at(args.seconds),
    })
    .returning();
  return row!;
}

/** A stretch of work that stopped on an error at `end`: the thread's failure entry. */
async function failedRun(agentId: string, start: number, end: number) {
  const id = randomUUID();
  await handle.db.insert(runs).values({ id, agentId, startedAt: at(start), endedAt: at(end), error: "run failed: dwar exploded" });
  return id;
}

const usage = { input_tokens: 5, output_tokens: 2, cache_creation_input_tokens: 1, cache_read_input_tokens: 50 };

async function turn(agentId: string, seconds: number, calls: Array<{ id: string; name: string }>, extra: object[] = []) {
  const id = randomUUID();
  await handle.db.insert(agentLogs).values({
    id,
    agentId,
    event: "response",
    createdAt: at(seconds),
    payload: { content: [...extra, ...calls.map((call) => ({ type: "tool_use", id: call.id, name: call.name, input: {} }))], usage },
  });
  return id;
}

async function result(agentId: string, seconds: number, toolUseId: string, name: string, content: string) {
  const id = randomUUID();
  await handle.db.insert(agentLogs).values({
    id,
    agentId,
    event: "tool_result",
    createdAt: at(seconds),
    payload: { tool_use_id: toolUseId, name, content, is_error: false },
  });
  return id;
}

type Page = { items: ThreadItem[]; next_before: string | null };

/** An item's key as a client merges it: a message's seq, a block's id with its entries' ords. */
const keys = (items: ThreadItem[]) =>
  items.map((item) => (item.type === "message" ? item.message.seq : `${item.id}[${item.entries.map((entry) => `${entry.ord}:${entry.type}`).join(",")}]`));

test("GET /agents/:id/thread serves the history: thread messages, and between them work blocks with their entries inline", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "thread-reader", systemPrompt: "reads" });
  await insertAgent(handle.db, { id: "thread-peer", systemPrompt: "peer" });
  const ask = await message({ from: null, to: agentId, content: "look into it", seconds: 0 });
  await turn(agentId, 10, [{ id: "r1", name: "read_file" }, { id: "w1", name: "web_fetch" }], [{ type: "thinking", thinking: "reading" }]);
  const bigLog = await result(agentId, 12, "r1", "read_file", "y".repeat(TOOL_RESULT_MAX_CHARS + 5));
  await result(agentId, 14, "w1", "web_fetch", "page");
  await turn(agentId, 20, [{ id: "s1", name: "send_message" }], [{ type: "text", text: "telling Ankur" }]);
  const reply = await message({ from: agentId, to: null, content: "found it", seconds: 25 });
  await result(agentId, 26, "s1", "send_message", "{}");
  await turn(agentId, 30, [{ id: "y1", name: "yield" }]);
  const peer = await message({ from: "thread-peer", to: agentId, content: "fyi", seconds: 50 });
  const reminder = await message({ from: agentId, to: agentId, content: "check again", seconds: 55, kind: "reminder" });
  await turn(agentId, 70, [{ id: "r2", name: "read_file" }]);
  await message({ from: agentId, to: "thread-peer", content: "not in this thread", seconds: 80 });

  const app = await appWith();
  try {
    const res = await app.inject({ method: "GET", url: `/agents/${agentId}/thread` });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as Page;
    assert.equal(body.next_before, null);
    assert.deepEqual(keys(body.items), [
      ask.seq,
      `work-${ask.seq}[0:turn,1:turn]`,
      reply.seq,
      `work-${reply.seq}[0:turn,1:message,2:message,3:turn]`,
    ]);
    const [message0, done, , trailing] = body.items as [ThreadItem, WorkItem, ThreadItem, WorkItem];
    assert.deepEqual({ ...done, entries: done.entries.length }, {
      type: "work",
      id: `work-${ask.seq}`,
      from_at: at(0).toISOString(),
      to_at: at(26).toISOString(),
      active_ms: 26_000,
      tool_calls: 3,
      usage: { calls: 2, input_tokens: 10, output_tokens: 4, cache_write: 2, cache_read: 100 },
      running: false,
      failed: false,
      entries: 2,
      in_flight: null,
    });
    // The yield turn begins at the reply's result (26); the read begins at the reminder that woke the agent (55).
    assert.deepEqual(
      [trailing.from_at, trailing.to_at, trailing.active_ms, trailing.tool_calls, trailing.running],
      [at(26).toISOString(), at(70).toISOString(), 4_000 + 15_000, 1, false],
    );
    assert.deepEqual(message0.type === "message" && message0.message, {
      id: ask.id,
      seq: ask.seq,
      kind: "message",
      from_agent_id: null,
      to_agent_id: agentId,
      content: "look into it",
      created_at: at(0).toISOString(),
    });
    const [reading, telling] = done.entries;
    if (reading?.type !== "turn" || telling?.type !== "turn") {
      throw new Error("expected turns");
    }
    assert.equal(reading.at, at(10).toISOString());
    assert.equal(reading.thinking, "reading");
    assert.deepEqual(reading.usage, { input_tokens: 5, output_tokens: 2, cache_write: 1, cache_read: 50 });
    assert.equal(reading.calls[0]!.log_id, bigLog);
    assert.deepEqual({ ...reading.calls[0]!.result!, content: reading.calls[0]!.result!.content.length }, {
      content: TOOL_RESULT_MAX_CHARS,
      is_error: false,
      truncated: true,
      chars: TOOL_RESULT_MAX_CHARS + 5,
    });
    assert.equal(telling.text, "telling Ankur");
    const [closing, fromPeer, fired, pending] = trailing.entries as [WorkEntry, WorkEntry, WorkEntry, WorkEntry];
    assert.deepEqual(closing.type === "turn" && closing.calls, [], "the yield call is never shown");
    assert.equal(fromPeer.type === "message" && fromPeer.message.id, peer.id);
    assert.equal(fired.type === "message" && fired.message.kind, "reminder");
    assert.equal(fired.type === "message" && fired.message.id, reminder.id);
    assert.deepEqual(pending.type === "turn" && [pending.calls[0]!.log_id, pending.calls[0]!.result], [null, null]);
  } finally {
    await app.close();
  }
});

test("thread pages go back by units with a cursor, a long block spanning pages under one id with its whole summary", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "thread-pager", systemPrompt: "pages" });
  const seqs: number[] = [];
  for (let index = 0; index < 4; index += 1) {
    const base = index * 100;
    seqs.push((await message({ from: null, to: agentId, content: `ask ${index}`, seconds: base })).seq);
    await turn(agentId, base + 10, [{ id: `c${index}`, name: "read_file" }]);
  }
  // The last ask's block is long: five turns.
  for (let index = 1; index < 5; index += 1) {
    await turn(agentId, 310 + index * 10, [{ id: `d${index}`, name: "read_file" }]);
  }
  const app = await appWith();
  try {
    const read = async (query: string) => {
      const res = await app.inject({ method: "GET", url: `/agents/${agentId}/thread?${query}` });
      assert.equal(res.statusCode, 200, res.body);
      return res.json() as Page;
    };
    const newest = await read("limit=3");
    assert.deepEqual(keys(newest.items), [`work-${seqs[3]}[2:turn,3:turn,4:turn]`]);
    const split = newest.items[0] as WorkItem;
    assert.deepEqual([split.tool_calls, split.usage.calls, split.from_at], [5, 5, at(300).toISOString()], "the summary covers the whole block");
    const second = await read(`limit=3&before=${encodeURIComponent(newest.next_before!)}`);
    assert.deepEqual(keys(second.items), [seqs[3], `work-${seqs[3]}[0:turn,1:turn]`]);
    assert.deepEqual((second.items[1] as WorkItem).tool_calls, 5);
    const third = await read(`limit=3&before=${encodeURIComponent(second.next_before!)}`);
    assert.deepEqual(keys(third.items), [`work-${seqs[1]}[0:turn]`, seqs[2], `work-${seqs[2]}[0:turn]`]);
    const oldest = await read(`limit=3&before=${encodeURIComponent(third.next_before!)}`);
    assert.deepEqual(keys(oldest.items), [seqs[0], `work-${seqs[0]}[0:turn]`, seqs[1]]);
    assert.equal(oldest.next_before, null);
  } finally {
    await app.close();
  }
});

test("a failure is an entry, and a block whose newest entry is one reads failed", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "thread-failer", systemPrompt: "fails" });
  const first = await message({ from: null, to: agentId, content: "try", seconds: 0 });
  await turn(agentId, 10, [{ id: "a", name: "read_file" }]);
  await failedRun(agentId, 1, 20);
  const second = await message({ from: null, to: agentId, content: "again", seconds: 100 });
  await failedRun(agentId, 101, 105);
  const third = await message({ from: null, to: agentId, content: "once more", seconds: 200 });
  await failedRun(agentId, 201, 205);
  await turn(agentId, 210, [{ id: "b", name: "read_file" }]);
  const app = await appWith();
  try {
    const body = (await app.inject({ method: "GET", url: `/agents/${agentId}/thread` })).json() as Page;
    assert.deepEqual(keys(body.items), [
      first.seq,
      `work-${first.seq}[0:turn,1:failure]`,
      second.seq,
      `work-${second.seq}[0:failure]`,
      third.seq,
      `work-${third.seq}[0:failure,1:turn]`,
    ]);
    assert.deepEqual(
      body.items.flatMap((item) => (item.type === "work" ? [item.failed] : [])),
      [true, true, false],
    );
    const failure = (body.items[1] as WorkItem).entries[1]!;
    assert.deepEqual(failure, { ord: 1, at: at(20).toISOString(), type: "failure" });
  } finally {
    await app.close();
  }
});

test("thread requests are validated with stable error codes, and /work is gone", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "thread-validator", systemPrompt: "validates" });
  const app = await appWith();
  try {
    const type = async (url: string, status: number) => {
      const res = await app.inject({ method: "GET", url });
      assert.equal(res.statusCode, status, `${url}: ${res.body}`);
      return (res.json() as { error: { type: string } }).error.type;
    };
    assert.equal(await type(`/agents/${agentId}/thread?before=abc`, 422), "invalid_cursor");
    assert.equal(await type(`/agents/${agentId}/thread?before=0`, 422), "invalid_cursor");
    assert.equal(await type(`/agents/${agentId}/thread?before=1.1.42`, 422), "invalid_cursor");
    assert.equal(await type(`/agents/${agentId}/thread?limit=501`, 422), "invalid_request");
    assert.equal(await type(`/agents/${agentId}/thread?wakes=1`, 422), "invalid_request");
    assert.equal(await type(`/agents/no-such-agent/thread`, 404), "not_found");
    const gone = await app.inject({ method: "GET", url: `/agents/${agentId}/work/work-start` });
    assert.equal(gone.statusCode, 404);
    const empty = (await app.inject({ method: "GET", url: `/agents/${agentId}/thread` })).json() as Page;
    assert.deepEqual(empty, { items: [], next_before: null });
  } finally {
    await app.close();
  }
});

test("timing: an agent with ~12k activity rows and ~2k thread messages", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "thread-heavy", systemPrompt: "busy" });
  const worker = await insertAgent(handle.db, { id: "thread-worker", systemPrompt: "no thread" });
  const thinking = "t".repeat(2000);
  // 2,000 exchanges a minute apart: Ankur asks, 3 turns and 3 results follow, the agent replies.
  await handle.sql`
    with g as (select i, timestamptz '2026-10-01T00:00:00Z' + i * interval '1 minute' as t from generate_series(0, 1999) i),
    m as (insert into messages (id, from_agent_id, to_agent_id, content, kind, created_at)
      select gen_random_uuid(), x.from_id, x.to_id, x.content, 'message', x.at
      from (select null::text as from_id, ${agentId}::text as to_id, 'ask' as content, t as at from g
            union all select ${agentId}, null, 'reply', t + interval '30 seconds' from g) x
      order by x.at)
    insert into agent_logs (id, agent_id, event, created_at, payload)
    select gen_random_uuid(), ${agentId}, e.event, g.t + (1 + k * 8 + e.off) * interval '1 second',
      case when e.event = 'response'
        then jsonb_build_object('content', jsonb_build_array(jsonb_build_object('type', 'thinking', 'thinking', ${thinking}::text),
               jsonb_build_object('type', 'tool_use', 'id', g.i::text || '-' || k, 'name', 'read_file', 'input', '{}'::jsonb)),
             'usage', jsonb_build_object('input_tokens', 10, 'output_tokens', 5, 'cache_creation_input_tokens', 0, 'cache_read_input_tokens', 100))
        else jsonb_build_object('tool_use_id', g.i::text || '-' || k, 'name', 'read_file', 'content', repeat('x', 3000), 'is_error', false) end
    from g cross join generate_series(0, 2) k cross join (values ('response', 0), ('tool_result', 2)) e(event, off)
  `;
  // A worker with no thread messages: all of its work is one block of 6,000 turns.
  await handle.sql`
    insert into agent_logs (id, agent_id, event, created_at, payload)
    select gen_random_uuid(), ${worker}, 'response', timestamptz '2026-10-01T00:00:00Z' + i * interval '1 minute' + k * interval '5 seconds',
      jsonb_build_object('content', jsonb_build_array(jsonb_build_object('type', 'tool_use', 'id', i::text || '-' || k, 'name', 'read_file', 'input', '{}'::jsonb)),
        'usage', jsonb_build_object('input_tokens', 1, 'output_tokens', 1, 'cache_creation_input_tokens', 0, 'cache_read_input_tokens', 0))
    from generate_series(0, 1999) i cross join generate_series(0, 2) k
  `;
  await handle.sql`analyze agent_logs`;
  await handle.sql`analyze messages`;
  const app = await appWith();
  try {
    const timed = async (label: string, url: string) => {
      const startedAt = performance.now();
      const res = await app.inject({ method: "GET", url });
      const ms = performance.now() - startedAt;
      assert.equal(res.statusCode, 200, res.body);
      console.log(`timing ${label}: ${ms.toFixed(1)} ms, ${res.body.length} bytes`);
      return res.json() as Page;
    };
    await timed("warmup", `/agents/${agentId}/thread`);
    const newest = await timed("thread newest page (100 units)", `/agents/${agentId}/thread`);
    assert.equal(newest.items.reduce((sum, item) => sum + (item.type === "message" ? 1 : item.entries.length), 0), 100);
    const early = encodeCursor({ at: Date.parse("2026-10-01T01:00:00Z") * 1000, rank: 0, tie: 1 });
    const oldest = await timed("thread early page (100 units)", `/agents/${agentId}/thread?before=${encodeURIComponent(early)}`);
    assert.ok(oldest.items.length > 0);
    await timed("thread newest page (500 units)", `/agents/${agentId}/thread?limit=500`);
    const workerThread = await timed("worker thread (one 6k-turn block)", `/agents/${worker}/thread`);
    assert.equal(workerThread.items.length, 1);
    const block = workerThread.items[0] as WorkItem;
    assert.deepEqual([block.usage.calls, block.entries.length, block.entries[0]!.ord], [6000, 100, 5900]);
    assert.notEqual(workerThread.next_before, null);
  } finally {
    await app.close();
  }
});
