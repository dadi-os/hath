/**
 * Reads for the thread timeline (docs/thread-api.md): a page of thread messages with the work
 * between them, and one work block's detail. The grouping itself is `groupWork` in timeline.ts.
 */

import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "./client.js";
import { agentLogs, messages, type MessageRow } from "./schema.js";
import { HathError } from "../errors.js";
import { TOOL_RESULT_MAX_CHARS, toMessageRecord, toToolCallResult, toTurnEntry, type ToolResultRow } from "../serialize.js";
import { groupWork, parseWorkId, toWorkItem, type ThreadMark, type WorkBlock, type WorkPass, type WorkTurn } from "../timeline.js";
import { YIELD, type ThreadItem, type WorkEntry } from "../types/domain.js";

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

type MarkedMessage = { row: MessageRow; at: number };

const toMark = (message: MarkedMessage): ThreadMark => ({ seq: message.row.seq, at: message.at, inbound: message.row.fromAgentId === null });

/** The span of work one read groups: from a thread message (or the start) to another (or now). */
type Span = { from: number | null; to: number | null };

/** What `groupWork` needs for a span, read in four queries. */
async function loadSpan(db: Db, agentId: string, span: Span, withArrivals: boolean, now: number) {
  const passRows = await db.execute<{ id: string; started: number; ended: number | null; failed: boolean }>(sql`
    select id, ${micros(sql`started_at`)} as started, ${micros(sql`ended_at`)} as ended, error is not null as failed
    from runs
    where agent_id = ${agentId}
      ${span.to === null ? sql`` : sql`and started_at < ${atMicros(span.to)}`}
      ${span.from === null ? sql`` : sql`and (ended_at is null or ended_at >= ${atMicros(span.from)})`}
  `);
  const passes: WorkPass[] = passRows.map((row) => ({ id: row.id, startedAt: row.started, endedAt: row.ended, failed: row.failed }));
  // Work that began in the span can run past its end: read up to where the last such pass ended.
  const until =
    span.to === null ? null : Math.max(span.to, ...passes.map((pass) => pass.endedAt ?? now));
  const range = (column: SQL) =>
    sql`${span.from === null ? sql`true` : sql`${column} >= ${atMicros(span.from)}`}
      and ${until === null ? sql`true` : sql`${column} <= ${atMicros(until)}`}`;
  const [turnRows, markRows, arrivalRows] = await Promise.all([
    db.execute<{ id: string; run_id: string | null; at: number; input: number; output: number; cache_write: number; cache_read: number; tools: string[] }>(sql`
      select id, run_id, ${micros(sql`created_at`)} as at,
        coalesce((payload->'usage'->>'input_tokens')::float8, 0) as input,
        coalesce((payload->'usage'->>'output_tokens')::float8, 0) as output,
        coalesce((payload->'usage'->>'cache_creation_input_tokens')::float8, 0) as cache_write,
        coalesce((payload->'usage'->>'cache_read_input_tokens')::float8, 0) as cache_read,
        coalesce(jsonb_path_query_array(payload->'content', '$[*] ? (@.type == "tool_use").name'), '[]'::jsonb) as tools
      from agent_logs
      where agent_id = ${agentId} and event = 'response' and ${range(sql`created_at`)}
      order by created_at, id
    `),
    db
      .select({ seq: messages.seq, at: micros(sql`${messages.createdAt}`), from: messages.fromAgentId })
      .from(messages)
      .where(and(threadOf(agentId), range(sql`${messages.createdAt}`)))
      .orderBy(asc(messages.seq)),
    withArrivals
      ? db.execute<{ id: string; run_id: string | null; at: number }>(sql`
          select id, run_id, ${micros(sql`created_at`)} as at
          from messages
          where to_agent_id = ${agentId} and from_agent_id is not null and kind <> 'utterance' and ${range(sql`created_at`)}
        `)
      : Promise.resolve([]),
  ]);
  const turns: WorkTurn[] = turnRows.map((row) => ({
    id: row.id,
    runId: row.run_id,
    at: row.at,
    usage: { input_tokens: row.input, output_tokens: row.output, cache_write: row.cache_write, cache_read: row.cache_read },
    toolCalls: row.tools.filter((name) => name !== YIELD).length,
  }));
  const marks: ThreadMark[] = markRows.map((row) => ({ seq: row.seq, at: row.at, inbound: row.from === null }));
  return { passes, turns, marks, arrivals: arrivalRows.map((row) => ({ id: row.id, runId: row.run_id, at: row.at })) };
}

/** A page of the thread, as `GET /agents/:id/thread` returns it. */
export type ThreadPage = { items: ThreadItem[]; next_before: string | null };

/**
 * loadThreadPage reads the `limit` newest thread messages before seq `before` (all when undefined)
 * and the work blocks between them; the newest page ends with the trailing block. The cursor is the
 * oldest message's seq, as a string.
 */
export async function loadThreadPage(db: Db, agentId: string, opts: { limit: number; before?: number; now: number }): Promise<ThreadPage> {
  const rows = await db
    .select({ row: messages, at: micros(sql`${messages.createdAt}`) })
    .from(messages)
    .where(and(threadOf(agentId), opts.before === undefined ? undefined : lt(messages.seq, opts.before)))
    .orderBy(desc(messages.seq))
    .limit(opts.limit + 1);
  const page = rows.slice(0, opts.limit).reverse();
  const older = rows[opts.limit];
  const newest = opts.before === undefined;
  const span: Span = { from: older?.at ?? null, to: newest ? null : (page.at(-1)?.at ?? null) };
  const data = await loadSpan(db, agentId, span, false, opts.now);
  const blocks = groupWork({ ...data, marks: mergeMarks(data.marks, [older, ...page]), now: opts.now });
  const items: ThreadItem[] = [];
  let previous: number | null = older?.row.seq ?? null;
  const pushBlock = (afterSeq: number | null) => {
    const block = blocks.get(afterSeq);
    if (block !== undefined) {
      items.push(toWorkItem(block));
    }
  };
  for (const message of page) {
    pushBlock(previous);
    items.push({ type: "message", message: toMessageRecord(message.row) });
    previous = message.row.seq;
  }
  if (newest) {
    pushBlock(previous);
  }
  return { items, next_before: older === undefined || page[0] === undefined ? null : String(page[0].row.seq) };
}

/** Thread messages the page read, joined to those the span read, in time order. */
function mergeMarks(read: ThreadMark[], page: Array<MarkedMessage | undefined>): ThreadMark[] {
  const bySeq = new Map(read.map((mark) => [mark.seq, mark]));
  for (const message of page) {
    if (message !== undefined) {
      bySeq.set(message.row.seq, toMark(message));
    }
  }
  return [...bySeq.values()].sort((a, b) => a.at - b.at || a.seq - b.seq);
}

/** One page of a work block's detail, as `GET /agents/:id/work/:work_id` returns it (without `in_flight`). */
export type WorkPage = { entries: WorkEntry[]; next_before: number | null; running: boolean };

/**
 * loadWorkPage reads the block `workId` names: its newest `limit` entries before ord `before`
 * (from the newest when undefined), oldest first. Throws `404 work_not_found` when the id names
 * no thread message of the agent.
 */
export async function loadWorkPage(
  db: Db,
  agentId: string,
  workId: string,
  opts: { limit: number; before?: number; now: number },
): Promise<WorkPage> {
  const afterSeq = parseWorkId(workId);
  const notFound = () => new HathError(404, "work_not_found", `agent ${agentId} has no work ${workId}`);
  if (afterSeq === undefined) {
    throw notFound();
  }
  const [mark] =
    afterSeq === null
      ? [undefined]
      : await db
          .select({ row: messages, at: micros(sql`${messages.createdAt}`) })
          .from(messages)
          .where(and(threadOf(agentId), eq(messages.seq, afterSeq)));
  if (afterSeq !== null && mark === undefined) {
    throw notFound();
  }
  const [next] = await db
    .select({ row: messages, at: micros(sql`${messages.createdAt}`) })
    .from(messages)
    .where(and(threadOf(agentId), afterSeq === null ? undefined : gt(messages.seq, afterSeq)))
    .orderBy(asc(messages.seq))
    .limit(1);
  const data = await loadSpan(db, agentId, { from: mark?.at ?? null, to: next?.at ?? null }, true, opts.now);
  const block: WorkBlock | undefined = groupWork({ ...data, marks: mergeMarks(data.marks, [mark, next]), now: opts.now }).get(afterSeq);
  if (block === undefined) {
    return { entries: [], next_before: null, running: false };
  }
  const end = Math.min(opts.before ?? block.members.length, block.members.length);
  const start = Math.max(0, end - opts.limit);
  const slice = block.members.slice(start, end);
  const turnIds = slice.filter((member) => member.type === "turn").map((member) => member.id);
  const messageIds = slice.filter((member) => member.type === "message").map((member) => member.id);
  const [turnRows, messageRows] = await Promise.all([
    turnIds.length === 0 ? Promise.resolve([]) : db.select().from(agentLogs).where(inArray(agentLogs.id, turnIds)),
    messageIds.length === 0 ? Promise.resolve([]) : db.select().from(messages).where(inArray(messages.id, messageIds)),
  ]);
  const useIds = turnRows.flatMap((row) => toolUseIds(row.payload));
  const results =
    useIds.length === 0
      ? []
      : await db.execute<{ id: string; tool_use_id: string; is_error: boolean; chars: number; head: string }>(sql`
          select id,
            payload->>'tool_use_id' as tool_use_id,
            (payload->>'is_error') = 'true' as is_error,
            char_length(coalesce(payload->>'content', '')) as chars,
            left(coalesce(payload->>'content', ''), ${TOOL_RESULT_MAX_CHARS}) as head
          from agent_logs
          where event = 'tool_result' and agent_id = ${agentId}
            and payload->>'tool_use_id' in (${sql.join(useIds.map((id) => sql`${id}`), sql`, `)})
        `);
  const byUse = new Map<string, ToolResultRow>(
    results.map((row) => [row.tool_use_id, { logId: row.id, result: toToolCallResult({ head: row.head, chars: row.chars, isError: row.is_error }) }]),
  );
  const turnsById = new Map(turnRows.map((row) => [row.id, row]));
  const messagesById = new Map(messageRows.map((row) => [row.id, row]));
  const entries = slice.map((member, index): WorkEntry => {
    const ord = start + index;
    if (member.type === "message") {
      const message = toMessageRecord(messagesById.get(member.id)!);
      return { ord, at: message.created_at, type: "message", message };
    }
    const turn = toTurnEntry(turnsById.get(member.id)!, byUse);
    return { ord, ...turn, calls: turn.calls.filter((call) => call.name !== YIELD) };
  });
  return { entries, next_before: start > 0 ? start : null, running: block.running };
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

