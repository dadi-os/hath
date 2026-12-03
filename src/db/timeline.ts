/**
 * Reads for the thread (docs/thread-api.md): a page of an agent's history, its thread messages and
 * the work blocks between them with their entries inline. The sweep that makes blocks is
 * `sweepBlocks` in timeline.ts.
 */

import { and, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "./client.js";
import { agentLogs, messages, type MessageRow } from "./schema.js";
import { HathError } from "../errors.js";
import { TOOL_RESULT_MAX_CHARS, toMessageRecord, toToolCallResult, toTurnEntry, type ToolResultRow } from "../serialize.js";
import {
  compareKeys,
  encodeCursor,
  eventKey,
  isoOfMicros,
  sweepBlocks,
  workId,
  type HistoryEvent,
  type UnitKey,
  type WorkBlock,
} from "../timeline.js";
import { YIELD, type InFlightThought, type ThreadItem, type WorkEntry, type WorkItem } from "../types/domain.js";

/** Epoch microseconds of a timestamptz column, exact in a float8 (well under 2^53). */
const micros = (column: SQL) => sql<number>`(extract(epoch from ${column}) * 1000000)::float8`;

/** A timestamptz from epoch microseconds, exact. */
const atMicros = (us: number) => sql`(timestamptz 'epoch' + ${Math.round(us)}::bigint * interval '1 microsecond')`;

/** Messages between Ankur and the agent, either way, that someone wrote: the thread's messages. */
function threadOf(agentId: string): SQL {
  return and(
    eq(messages.kind, "message"),
    or(
      and(isNull(messages.fromAgentId), eq(messages.toAgentId, agentId)),
      and(eq(messages.fromAgentId, agentId), isNull(messages.toAgentId)),
    ),
  )!;
}

/** Every message of the agent's history: its thread messages and every message that reached it. */
function historyOf(agentId: string): SQL {
  return or(eq(messages.toAgentId, agentId), and(eq(messages.fromAgentId, agentId), isNull(messages.toAgentId), eq(messages.kind, "message")))!;
}

const isThread = (row: MessageRow) => row.kind === "message" && (row.fromAgentId === null || row.toAgentId === null);

/** Rows of `column`/`tie` keyed below `key`, for a unit source of `rank`. */
function keyedBefore(column: SQL, tie: SQL, rank: 0 | 1 | 2, key: UnitKey): SQL {
  const at = atMicros(key.at);
  const same = rank < key.rank ? sql`true` : rank > key.rank ? sql`false` : sql`${tie} < ${key.tie}`;
  return sql`(${column} < ${at} or (${column} = ${at} and ${same}))`;
}

/** One unit of the history as a page reads it. */
type Unit =
  | { key: UnitKey; kind: "message"; row: MessageRow }
  | { key: UnitKey; kind: "turn"; id: string }
  | { key: UnitKey; kind: "failure"; id: string };

/** readUnits reads the newest `count` units below `before` (all when undefined), newest first. */
async function readUnits(db: Db, agentId: string, before: UnitKey | undefined, count: number): Promise<Unit[]> {
  const [messageRows, turnRows, failureRows] = await Promise.all([
    db
      .select({ row: messages, at: micros(sql`${messages.createdAt}`) })
      .from(messages)
      .where(and(historyOf(agentId), before === undefined ? undefined : keyedBefore(sql`${messages.createdAt}`, sql`${messages.seq}`, 0, before)))
      .orderBy(desc(messages.createdAt), desc(messages.seq))
      .limit(count),
    db.execute<{ id: string; at: number }>(sql`
      select id, ${micros(sql`created_at`)} as at from agent_logs
      where agent_id = ${agentId} and event = 'response'
        ${before === undefined ? sql`` : sql`and ${keyedBefore(sql`created_at`, sql`id`, 1, before)}`}
      order by created_at desc, id desc
      limit ${count}
    `),
    db.execute<{ id: string; at: number }>(sql`
      select id, ${micros(sql`ended_at`)} as at from runs
      where agent_id = ${agentId} and error is not null and ended_at is not null
        ${before === undefined ? sql`` : sql`and ${keyedBefore(sql`ended_at`, sql`id`, 2, before)}`}
      order by ended_at desc, id desc
      limit ${count}
    `),
  ]);
  const units: Unit[] = [
    ...messageRows.map((m): Unit => ({ key: { at: m.at, rank: 0, tie: m.row.seq }, kind: "message", row: m.row })),
    ...turnRows.map((t): Unit => ({ key: { at: t.at, rank: 1, tie: t.id }, kind: "turn", id: t.id })),
    ...failureRows.map((f): Unit => ({ key: { at: f.at, rank: 2, tie: f.id }, kind: "failure", id: f.id })),
  ];
  return units.sort((a, b) => compareKeys(b.key, a.key)).slice(0, count);
}

type Mark = { key: UnitKey; seq: number; inbound: boolean };

/** markNear is the thread message just below `key` (`before`) or just above it. */
async function markNear(db: Db, agentId: string, key: UnitKey, side: "before" | "after"): Promise<Mark | null> {
  const at = atMicros(key.at);
  const column = sql`${messages.createdAt}`;
  const bound =
    side === "before"
      ? keyedBefore(column, sql`${messages.seq}`, 0, key)
      : sql`(${column} > ${at} or (${column} = ${at} and ${key.rank === 0 ? sql`${messages.seq} > ${key.tie}` : sql`false`}))`;
  const [row] = await db
    .select({ seq: messages.seq, at: micros(column), from: messages.fromAgentId })
    .from(messages)
    .where(and(threadOf(agentId), bound))
    .orderBy(side === "before" ? sql`${column} desc, ${messages.seq} desc` : sql`${column} asc, ${messages.seq} asc`)
    .limit(1);
  return row === undefined ? null : { key: { at: row.at, rank: 0, tie: row.seq }, seq: row.seq, inbound: row.from === null };
}

/**
 * readSpan reads, light, every event of the history from the thread message `start` (the start when
 * null) up to `end` (now when null), and the floor: the newest log row or arrival before it.
 */
async function readSpan(db: Db, agentId: string, start: Mark | null, end: Mark | null) {
  const from = start?.key.at ?? null;
  const to = end?.key.at ?? null;
  const range = (column: SQL, upTo: number | null) =>
    sql`${from === null ? sql`true` : sql`${column} >= ${atMicros(from)}`} and ${upTo === null ? sql`true` : sql`${column} <= ${atMicros(upTo)}`}`;
  // A turn just before `end` can log its results after it: read results up to the next turn.
  const [next] =
    to === null
      ? []
      : await db.execute<{ at: number }>(sql`
          select ${micros(sql`created_at`)} as at from agent_logs
          where agent_id = ${agentId} and event = 'response' and created_at > ${atMicros(to)}
          order by created_at limit 1
        `);
  const resultsTo = to === null ? null : (next?.at ?? null);
  const [messageRows, turnRows, resultRows, failureRows, floorRows] = await Promise.all([
    db
      .select({ id: messages.id, seq: messages.seq, kind: messages.kind, from: messages.fromAgentId, to: messages.toAgentId, at: micros(sql`${messages.createdAt}`) })
      .from(messages)
      .where(and(historyOf(agentId), range(sql`${messages.createdAt}`, to))),
    db.execute<{ id: string; at: number; input: number; output: number; cache_write: number; cache_read: number; tools: string[] }>(sql`
      select id, ${micros(sql`created_at`)} as at,
        coalesce((payload->'usage'->>'input_tokens')::float8, 0) as input,
        coalesce((payload->'usage'->>'output_tokens')::float8, 0) as output,
        coalesce((payload->'usage'->>'cache_creation_input_tokens')::float8, 0) as cache_write,
        coalesce((payload->'usage'->>'cache_read_input_tokens')::float8, 0) as cache_read,
        coalesce(jsonb_path_query_array(payload->'content', '$[*] ? (@.type == "tool_use").name'), '[]'::jsonb) as tools
      from agent_logs
      where agent_id = ${agentId} and event = 'response' and ${range(sql`created_at`, to)}
    `),
    db.execute<{ at: number }>(sql`
      select ${micros(sql`created_at`)} as at from agent_logs
      where agent_id = ${agentId} and event = 'tool_result'
        and ${from === null ? sql`true` : sql`created_at >= ${atMicros(from)}`}
        and ${resultsTo === null ? sql`true` : sql`created_at < ${atMicros(resultsTo)}`}
    `),
    db.execute<{ id: string; at: number }>(sql`
      select id, ${micros(sql`ended_at`)} as at from runs
      where agent_id = ${agentId} and error is not null and ended_at is not null and ${range(sql`ended_at`, to)}
    `),
    from === null
      ? Promise.resolve([])
      : db.execute<{ at: number | null }>(sql`
          select greatest(
            (select ${micros(sql`max(created_at)`)} from agent_logs where agent_id = ${agentId} and created_at < ${atMicros(from)}),
            (select ${micros(sql`max(created_at)`)} from messages where to_agent_id = ${agentId} and created_at < ${atMicros(from)})
          ) as at
        `),
  ]);
  const inSpan = (key: UnitKey) => (start === null || compareKeys(key, start.key) >= 0) && (end === null || compareKeys(key, end.key) < 0);
  const events: HistoryEvent[] = [
    ...messageRows.map((row): HistoryEvent =>
      row.kind === "message" && (row.from === null || row.to === null)
        ? { kind: "mark", seq: row.seq, at: row.at, inbound: row.from === null }
        : { kind: "arrival", id: row.id, seq: row.seq, at: row.at },
    ),
    ...turnRows.map((row): HistoryEvent => ({
      kind: "turn",
      id: row.id,
      at: row.at,
      usage: { input_tokens: row.input, output_tokens: row.output, cache_write: row.cache_write, cache_read: row.cache_read },
      toolCalls: row.tools.filter((name) => name !== YIELD).length,
    })),
    ...failureRows.map((row): HistoryEvent => ({ kind: "failure", id: row.id, at: row.at })),
  ].filter((event) => inSpan(eventKey(event)));
  events.push(...resultRows.map((row): HistoryEvent => ({ kind: "result", at: row.at })));
  events.sort((a, b) => compareKeys(eventKey(a), eventKey(b)));
  return { events, floor: floorRows[0]?.at ?? null };
}

/** A page of the thread, as `GET /agents/:id/thread` returns it. */
export type ThreadPage = { items: ThreadItem[]; next_before: string | null };

/**
 * loadThreadPage reads the newest `limit` units of the agent's history below `before` (from the
 * newest when undefined): its thread messages, and the work blocks it holds entries of, each with
 * its whole block's summary and the page's entries. `working` and `inFlight` are the agent's live
 * state, which make its trailing block run.
 */
export async function loadThreadPage(
  db: Db,
  agentId: string,
  opts: { limit: number; before?: UnitKey; now: number; working: boolean; inFlight: InFlightThought | null },
): Promise<ThreadPage> {
  const units = await readUnits(db, agentId, opts.before, opts.limit + 1);
  const page = units.slice(0, opts.limit).reverse();
  const newest = opts.before === undefined;
  const first = page[0];
  const last = page.at(-1);
  if (first === undefined && !newest) {
    return { items: [], next_before: null };
  }
  const asMark = (unit: Unit | undefined): Mark | null =>
    unit?.kind === "message" && isThread(unit.row) ? { key: unit.key, seq: unit.row.seq, inbound: unit.row.fromAgentId === null } : null;
  const start = first === undefined ? null : (asMark(first) ?? (await markNear(db, agentId, first.key, "before")));
  const end = newest || last === undefined ? null : (asMark(last) ?? (await markNear(db, agentId, last.key, "after")));
  const span = await readSpan(db, agentId, start, end);
  const blocks = sweepBlocks({
    events: span.events,
    startSeq: start?.seq ?? null,
    floor: span.floor,
    trailing: end === null,
    working: opts.working,
    now: opts.now,
  });
  const placed = new Map<string, { block: WorkBlock; ord: number }>();
  for (const block of blocks.values()) {
    block.members.forEach((member, ord) => placed.set(`${member.type}:${member.id}`, { block, ord }));
  }

  const turnIds = page.flatMap((unit) => (unit.kind === "turn" ? [unit.id] : []));
  const turnRows = turnIds.length === 0 ? [] : await db.select().from(agentLogs).where(inArray(agentLogs.id, turnIds));
  const byUse = await readResults(db, agentId, turnRows.flatMap((row) => toolUseIds(row.payload)));
  const turnsById = new Map(turnRows.map((row) => [row.id, row]));

  const items: ThreadItem[] = [];
  const workItems = new Map<WorkBlock, WorkItem>();
  const workItemOf = (block: WorkBlock): WorkItem => {
    let item = workItems.get(block);
    if (item === undefined) {
      item = toWorkItem(block, block.running ? opts.inFlight : null);
      workItems.set(block, item);
      items.push(item);
    }
    return item;
  };
  for (const unit of page) {
    if (unit.kind === "message" && isThread(unit.row)) {
      items.push({ type: "message", message: toMessageRecord(unit.row) });
      continue;
    }
    const memberKey = unit.kind === "message" ? `message:${unit.row.id}` : `${unit.kind}:${unit.id}`;
    const spot = placed.get(memberKey);
    if (spot === undefined) {
      throw new HathError(500, "internal_error", `thread of ${agentId}: ${memberKey} fell outside every block`);
    }
    const at = isoOfMicros(unit.key.at);
    let entry: WorkEntry;
    if (unit.kind === "message") {
      entry = { ord: spot.ord, at: unit.row.createdAt.toISOString(), type: "message", message: toMessageRecord(unit.row) };
    } else if (unit.kind === "failure") {
      entry = { ord: spot.ord, at, type: "failure" };
    } else {
      const turn = toTurnEntry(turnsById.get(unit.id)!, byUse);
      entry = { ord: spot.ord, ...turn, calls: turn.calls.filter((call) => call.name !== YIELD) };
    }
    workItemOf(spot.block).entries.push(entry);
  }
  for (const block of blocks.values()) {
    if (block.running) {
      workItemOf(block);
    }
  }
  return { items, next_before: units.length > opts.limit && first !== undefined ? encodeCursor(first.key) : null };
}

/** toWorkItem is a block's summary as the thread serves it, with no entries yet. */
function toWorkItem(block: WorkBlock, inFlight: InFlightThought | null): WorkItem {
  return {
    type: "work",
    id: workId(block.afterSeq),
    from_at: isoOfMicros(block.fromAt),
    to_at: block.toAt === null ? null : isoOfMicros(block.toAt),
    active_ms: Math.round(block.activeUs / 1000),
    tool_calls: block.toolCalls,
    usage: block.usage,
    running: block.running,
    failed: block.failed,
    entries: [],
    in_flight: inFlight,
  };
}

/** readResults reads the results of the tool calls `useIds`, cut for a page. */
async function readResults(db: Db, agentId: string, useIds: string[]): Promise<Map<string, ToolResultRow>> {
  if (useIds.length === 0) {
    return new Map();
  }
  const rows = await db.execute<{ id: string; tool_use_id: string; is_error: boolean; chars: number; head: string }>(sql`
    select id,
      payload->>'tool_use_id' as tool_use_id,
      (payload->>'is_error') = 'true' as is_error,
      char_length(coalesce(payload->>'content', '')) as chars,
      left(coalesce(payload->>'content', ''), ${TOOL_RESULT_MAX_CHARS}) as head
    from agent_logs
    where event = 'tool_result' and agent_id = ${agentId}
      and payload->>'tool_use_id' in (${sql.join(useIds.map((id) => sql`${id}`), sql`, `)})
  `);
  return new Map(
    rows.map((row) => [row.tool_use_id, { logId: row.id, result: toToolCallResult({ head: row.head, chars: row.chars, isError: row.is_error }) }]),
  );
}

/** The ids of a response payload's `tool_use` blocks, other than `yield`. */
function toolUseIds(payload: Record<string, unknown>): string[] {
  const content = payload.content;
  if (!Array.isArray(content)) {
    return [];
  }
  return content.flatMap((block: unknown) => {
    const use = block as { type?: unknown; id?: unknown; name?: unknown };
    return use.type === "tool_use" && typeof use.id === "string" && use.name !== YIELD ? [use.id] : [];
  });
}
