import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { agentLogs, messages, runs } from "../src/db/schema.js";
import { createRuntime } from "../src/runtime/engine.js";
import { TOOL_RESULT_MAX_CHARS } from "../src/serialize.js";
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

async function message(args: { from: string | null; to: string | null; content: string; seconds: number; runId?: string; kind?: "message" | "notice" | "reminder" }) {
  const [row] = await handle.db
    .insert(messages)
    .values({
      id: randomUUID(),
      fromAgentId: args.from,
      toAgentId: args.to,
      content: args.content,
      kind: args.kind ?? "message",
      runId: args.runId ?? null,
      createdAt: at(args.seconds),
    })
    .returning();
  return row!;
}

async function run(agentId: string, start: number, end: number | null, error: string | null = null) {
  const id = randomUUID();
  await handle.db.insert(runs).values({ id, agentId, startedAt: at(start), endedAt: end === null ? null : at(end), error });
  return id;
}

const usage = { input_tokens: 5, output_tokens: 2, cache_creation_input_tokens: 1, cache_read_input_tokens: 50 };

async function turn(agentId: string, runId: string | null, seconds: number, calls: Array<{ id: string; name: string }>, extra: object[] = []) {
  const id = randomUUID();
  await handle.db.insert(agentLogs).values({
    id,
    agentId,
    event: "response",
    runId,
    createdAt: at(seconds),
    payload: { content: [...extra, ...calls.map((call) => ({ type: "tool_use", id: call.id, name: call.name, input: {} }))], usage },
  });
  return id;
}

async function result(agentId: string, runId: string, seconds: number, toolUseId: string, name: string, content: string) {
  const id = randomUUID();
  await handle.db.insert(agentLogs).values({
    id,
    agentId,
    event: "tool_result",
    runId,
    createdAt: at(seconds),
    payload: { tool_use_id: toolUseId, name, content, is_error: false },
  });
  return id;
}

test("GET /agents/:id/thread serves thread messages with the work between them, newest page ending on the trailing block", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "thread-reader", systemPrompt: "reads" });
  await insertAgent(handle.db, { id: "thread-peer", systemPrompt: "peer" });
  const ask = await message({ from: null, to: agentId, content: "look into it", seconds: 0 });
  const first = await run(agentId, 1, 40);
  await turn(agentId, first, 10, [{ id: "r1", name: "read_file" }, { id: "w1", name: "web_fetch" }]);
  await turn(agentId, first, 20, [{ id: "s1", name: "send_message" }]);
  const reply = await message({ from: agentId, to: null, content: "found it", seconds: 25, runId: first });
  await turn(agentId, first, 30, [{ id: "y1", name: "yield" }]);
  await message({ from: "thread-peer", to: agentId, content: "fyi", seconds: 50, kind: "message" });
  await message({ from: agentId, to: agentId, content: "reminder", seconds: 55, kind: "reminder" });
  const later = await run(agentId, 60, null);
  await turn(agentId, later, 70, [{ id: "r2", name: "read_file" }]);

  const app = await appWith();
  try {
    const res = await app.inject({ method: "GET", url: `/agents/${agentId}/thread` });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { items: ThreadItem[]; next_before: string | null };
    assert.equal(body.next_before, null);
    assert.deepEqual(
      body.items.map((item) => (item.type === "message" ? `message:${item.message.seq}` : item.id)),
      [`message:${ask.seq}`, `work-${ask.seq}`, `message:${reply.seq}`, `work-${reply.seq}`],
    );
    const [, done, , trailing] = body.items as [ThreadItem, WorkItem, ThreadItem, WorkItem];
    assert.deepEqual(done, {
      type: "work",
      id: `work-${ask.seq}`,
      from_at: at(1).toISOString(),
      to_at: at(40).toISOString(),
      active_ms: 39_000,
      tool_calls: 3,
      usage: { calls: 3, input_tokens: 15, output_tokens: 6, cache_write: 3, cache_read: 150 },
      running: false,
      failed: false,
    });
    assert.equal(trailing.running, true);
    assert.equal(trailing.to_at, null);
    assert.equal(trailing.tool_calls, 1);
    const message0 = body.items[0]!;
    assert.deepEqual(message0.type === "message" && message0.message, {
      id: ask.id,
      seq: ask.seq,
      kind: "message",
      from_agent_id: null,
      to_agent_id: agentId,
      content: "look into it",
      created_at: at(0).toISOString(),
    });
  } finally {
    await app.close();
  }
});

test("thread pages go back by message with a cursor, each older page holding the work before its messages", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "thread-pager", systemPrompt: "pages" });
  const seqs: number[] = [];
  for (let index = 0; index < 5; index += 1) {
    const base = index * 100;
    seqs.push((await message({ from: null, to: agentId, content: `ask ${index}`, seconds: base })).seq);
    const id = await run(agentId, base + 1, base + 30);
    await turn(agentId, id, base + 10, [{ id: `c${index}`, name: "read_file" }]);
  }
  const app = await appWith();
  try {
    const read = async (query: string) => {
      const res = await app.inject({ method: "GET", url: `/agents/${agentId}/thread?${query}` });
      assert.equal(res.statusCode, 200, res.body);
      return res.json() as { items: ThreadItem[]; next_before: string | null };
    };
    const ids = (items: ThreadItem[]) => items.map((item) => (item.type === "message" ? item.message.seq : item.id));
    const newest = await read("limit=2");
    assert.deepEqual(ids(newest.items), [`work-${seqs[2]}`, seqs[3], `work-${seqs[3]}`, seqs[4], `work-${seqs[4]}`]);
    assert.equal(newest.next_before, String(seqs[3]));
    const middle = await read(`limit=2&before=${newest.next_before}`);
    assert.deepEqual(ids(middle.items), [`work-${seqs[0]}`, seqs[1], `work-${seqs[1]}`, seqs[2]]);
    const oldest = await read(`limit=2&before=${middle.next_before}`);
    assert.deepEqual(ids(oldest.items), [seqs[0]]);
    assert.equal(oldest.next_before, null);
  } finally {
    await app.close();
  }
});

test("GET /agents/:id/work/:work_id serves a block's turns and arrivals, newest first by page, yield left out", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "work-reader", systemPrompt: "works" });
  await insertAgent(handle.db, { id: "work-peer", systemPrompt: "peer" });
  const ask = await message({ from: null, to: agentId, content: "go", seconds: 0 });
  const id = await run(agentId, 1, 60);
  const peer = await message({ from: "work-peer", to: agentId, content: "context", seconds: 5, runId: id });
  const firstTurn = await turn(agentId, id, 10, [{ id: "big", name: "read_file" }], [{ type: "thinking", thinking: "reading" }]);
  const bigLog = await result(agentId, id, 11, "big", "read_file", "y".repeat(TOOL_RESULT_MAX_CHARS + 5));
  await turn(agentId, id, 20, [{ id: "pending", name: "web_fetch" }], [{ type: "text", text: "checking" }]);
  await turn(agentId, id, 30, [{ id: "y", name: "yield" }]);
  await message({ from: agentId, to: null, content: "done", seconds: 40, runId: id });

  const app = await appWith();
  try {
    const res = await app.inject({ method: "GET", url: `/agents/${agentId}/work/work-${ask.seq}` });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { entries: WorkEntry[]; next_before: number | null; in_flight: unknown };
    assert.deepEqual(body.entries.map((entry) => [entry.ord, entry.type]), [[0, "message"], [1, "turn"], [2, "turn"], [3, "turn"]]);
    assert.equal(body.next_before, null);
    assert.equal(body.in_flight, null);
    const [arrival, reading, checking, closing] = body.entries;
    assert.equal(arrival!.type === "message" && arrival!.message.id, peer.id);
    if (reading?.type !== "turn" || checking?.type !== "turn" || closing?.type !== "turn") {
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
    assert.equal(checking.text, "checking");
    assert.deepEqual([checking.calls[0]!.log_id, checking.calls[0]!.result], [null, null]);
    assert.deepEqual(closing.calls, [], "the yield call is never shown");
    assert.ok(firstTurn);

    const page = (await app.inject({ method: "GET", url: `/agents/${agentId}/work/work-${ask.seq}?limit=2` })).json() as {
      entries: WorkEntry[];
      next_before: number | null;
    };
    assert.deepEqual(page.entries.map((entry) => entry.ord), [2, 3]);
    assert.equal(page.next_before, 2);
    const earlier = (await app.inject({ method: "GET", url: `/agents/${agentId}/work/work-${ask.seq}?limit=2&before=2` })).json() as {
      entries: WorkEntry[];
      next_before: number | null;
    };
    assert.deepEqual(earlier.entries.map((entry) => entry.ord), [0, 1]);
    assert.equal(earlier.next_before, null);

    const empty = (await app.inject({ method: "GET", url: `/agents/${agentId}/work/work-start` })).json() as { entries: WorkEntry[] };
    assert.deepEqual(empty.entries, []);
  } finally {
    await app.close();
  }
});

test("thread and work requests are validated with stable error codes", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "thread-validator", systemPrompt: "validates" });
  const other = await insertAgent(handle.db, { id: "thread-other", systemPrompt: "other" });
  const foreign = await message({ from: null, to: other, content: "not yours", seconds: 0 });
  const app = await appWith();
  try {
    const type = async (url: string, status: number) => {
      const res = await app.inject({ method: "GET", url });
      assert.equal(res.statusCode, status, `${url}: ${res.body}`);
      return (res.json() as { error: { type: string } }).error.type;
    };
    assert.equal(await type(`/agents/${agentId}/thread?before=abc`, 422), "invalid_cursor");
    assert.equal(await type(`/agents/${agentId}/thread?before=0`, 422), "invalid_cursor");
    assert.equal(await type(`/agents/${agentId}/thread?limit=101`, 422), "invalid_request");
    assert.equal(await type(`/agents/${agentId}/thread?wakes=1`, 422), "invalid_request");
    assert.equal(await type(`/agents/no-such-agent/thread`, 404), "not_found");
    assert.equal(await type(`/agents/${agentId}/work/work-${foreign.seq}`, 404), "work_not_found");
    assert.equal(await type(`/agents/${agentId}/work/run-1`, 404), "work_not_found");
    assert.equal(await type(`/agents/${agentId}/work/work-start?before=-1`, 422), "invalid_cursor");
    assert.equal(await type(`/agents/${agentId}/work/work-start?limit=501`, 422), "invalid_request");
  } finally {
    await app.close();
  }
});

test("timing: an agent with ~12k activity rows and ~2k thread messages", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "thread-heavy", systemPrompt: "busy" });
  const worker = await insertAgent(handle.db, { id: "thread-worker", systemPrompt: "no thread" });
  const thinking = "t".repeat(2000);
  // 2,000 exchanges a minute apart: Ankur asks, a run of 3 turns and 3 results follows, the agent replies.
  await handle.sql`
    with g as (select i, timestamptz '2026-10-01T00:00:00Z' + i * interval '1 minute' as t from generate_series(0, 1999) i),
    r as (insert into runs (id, agent_id, started_at, ended_at) select gen_random_uuid(), ${agentId}, t + interval '1 second', t + interval '40 seconds' from g returning id, started_at),
    m as (insert into messages (id, from_agent_id, to_agent_id, content, kind, created_at)
      select gen_random_uuid(), x.from_id, x.to_id, x.content, 'message', x.at
      from (select null::text as from_id, ${agentId}::text as to_id, 'ask' as content, t as at from g
            union all select ${agentId}, null, 'reply', t + interval '30 seconds' from g) x
      order by x.at)
    insert into agent_logs (id, agent_id, event, run_id, created_at, payload)
    select gen_random_uuid(), ${agentId}, e.event, r.id, r.started_at + (k * 8 + e.off) * interval '1 second',
      case when e.event = 'response'
        then jsonb_build_object('content', jsonb_build_array(jsonb_build_object('type', 'thinking', 'thinking', ${thinking}::text),
               jsonb_build_object('type', 'tool_use', 'id', r.id::text || k, 'name', 'read_file', 'input', '{}'::jsonb)),
             'usage', jsonb_build_object('input_tokens', 10, 'output_tokens', 5, 'cache_creation_input_tokens', 0, 'cache_read_input_tokens', 100))
        else jsonb_build_object('tool_use_id', r.id::text || k, 'name', 'read_file', 'content', repeat('x', 3000), 'is_error', false) end
    from r cross join generate_series(0, 2) k cross join (values ('response', 0), ('tool_result', 2)) e(event, off)
  `;
  // A worker with no thread messages: all of its work is one block of 6,000 turns.
  await handle.sql`
    with r as (insert into runs (id, agent_id, started_at, ended_at)
      select gen_random_uuid(), ${worker}, timestamptz '2026-10-01T00:00:00Z' + i * interval '1 minute', timestamptz '2026-10-01T00:00:30Z' + i * interval '1 minute'
      from generate_series(0, 1999) i returning id, started_at)
    insert into agent_logs (id, agent_id, event, run_id, created_at, payload)
    select gen_random_uuid(), ${worker}, 'response', r.id, r.started_at + k * interval '5 seconds',
      jsonb_build_object('content', jsonb_build_array(jsonb_build_object('type', 'tool_use', 'id', r.id::text || k, 'name', 'read_file', 'input', '{}'::jsonb)),
        'usage', jsonb_build_object('input_tokens', 1, 'output_tokens', 1, 'cache_creation_input_tokens', 0, 'cache_read_input_tokens', 0))
    from r cross join generate_series(0, 2) k
  `;
  await handle.sql`analyze agent_logs`;
  await handle.sql`analyze messages`;
  await handle.sql`analyze runs`;
  const app = await appWith();
  try {
    const timed = async (label: string, url: string) => {
      const startedAt = performance.now();
      const res = await app.inject({ method: "GET", url });
      const ms = performance.now() - startedAt;
      assert.equal(res.statusCode, 200, res.body);
      console.log(`timing ${label}: ${ms.toFixed(1)} ms, ${res.body.length} bytes`);
      return res.json() as { items?: ThreadItem[]; next_before?: string | number | null; entries?: WorkEntry[] };
    };
    await timed("warmup", `/agents/${agentId}/thread`);
    const newest = await timed("thread newest page (30)", `/agents/${agentId}/thread`);
    assert.equal(newest.items!.length, 45, "30 messages and the work after each of the 15 asks");
    const [firstSeq] = await handle.sql<{ seq: number }[]>`select min(seq)::int as seq from messages where to_agent_id = ${agentId}`;
    await timed("thread oldest page (30)", `/agents/${agentId}/thread?before=${firstSeq!.seq + 60}`);
    await timed("thread newest page (100)", `/agents/${agentId}/thread?limit=100`);
    const block = newest.items!.find((item) => item.type === "work") as WorkItem;
    await timed("work of one block", `/agents/${agentId}/work/${block.id}`);
    const workerThread = await timed("worker thread (one 6k-turn block)", `/agents/${worker}/thread`);
    assert.equal(workerThread.items!.length, 1);
    const workerWork = await timed("worker work, newest 100", `/agents/${worker}/work/work-start`);
    assert.equal(workerWork.entries!.length, 100);
    assert.equal(workerWork.next_before, 5900);
  } finally {
    await app.close();
  }
});
