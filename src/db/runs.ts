/** Durable run rows: written when a run starts, closed when it ends. */

import { and, asc, desc, eq, inArray, lt, min, or, sql } from "drizzle-orm";
import type { Db } from "./client.js";
import { agentLogs, messages, runs, watches, type RunRow } from "./schema.js";
import { HathError } from "../errors.js";
import {
  isActivityTrimmed,
  orderEntries,
  runOutcome,
  TOOL_RESULT_MAX_CHARS,
  toMessageRecord,
  toToolCallResult,
  toTurnEntry,
  type ToolResultRow,
} from "../serialize.js";
import { SEND_MESSAGE, type RunCounts, type RunEntry, type RunRecord, type RunUsage } from "../types/domain.js";

/** Record a run's start: its id, agent, and the message that started it (null for none). */
export async function insertRun(db: Db, args: { id: string; agentId: string; openedByMessageId: string | null }): Promise<void> {
  await db.insert(runs).values({ id: args.id, agentId: args.agentId, openedByMessageId: args.openedByMessageId });
}

/** Close a run: when it ended, and the error it failed with, if any. */
export async function endRun(db: Db, id: string, endedAt: Date, error: string | null): Promise<void> {
  await db.update(runs).set({ endedAt, error }).where(eq(runs.id, id));
}

/** A run a restart cut short (see closeInterruptedRuns). */
export type InterruptedRun = {
  id: string;
  agent_id: string;
  opened_by_message_id: string | null;
  /** Its newest log row's time, or null when it had logged nothing: no model call had returned. */
  last_logged_at: Date | null;
};

/**
 * Close every run still open at boot: a restart ended them without a word. Each ends at its
 * last logged step (or its start, when it logged none) with `error` set. Call before any new
 * run starts. Returns the runs it closed.
 */
export async function closeInterruptedRuns(db: Db, error: string): Promise<InterruptedRun[]> {
  const closed = await db.execute<InterruptedRun & { last_logged_at: string | Date | null }>(sql`
    with last as (
      select r.id, (select max(l.created_at) from agent_logs l where l.run_id = r.id) as last_logged_at
      from ${runs} r
      where r.ended_at is null
    )
    update ${runs} r
    set ended_at = coalesce(last.last_logged_at, r.started_at), error = ${error}
    from last
    where r.id = last.id
    returning r.id, r.agent_id, r.opened_by_message_id, last.last_logged_at
  `);
  return closed.map((row) => ({ ...row, last_logged_at: row.last_logged_at === null ? null : new Date(row.last_logged_at) }));
}

/**
 * BRIDGE: removed once both apps read /thread (see tracked cleanup).
 * runCounts counts a run's activity: every tool result logged in it, the successful
 * send_message results among them, and the messages it received (stamped with it, the agent's
 * own messages to Ankur aside).
 */
export async function runCounts(db: Db, runId: string): Promise<RunCounts> {
  const [row] = await db.execute<RunCounts>(sql`
    select
      (select count(*)::int from agent_logs where run_id = ${runId} and event = 'tool_result') as tool_calls,
      (select count(*)::int from agent_logs
        where run_id = ${runId} and event = 'tool_result' and payload->>'name' = ${SEND_MESSAGE} and payload->>'is_error' = 'false') as messages_sent,
      (select count(*)::int from messages where run_id = ${runId} and to_agent_id is not null) as messages_received
  `);
  if (!row) {
    throw new Error(`run counts for ${runId} returned no row`);
  }
  return row;
}

/** BRIDGE: removed once both apps read /thread (see tracked cleanup). requireRun loads run `runId` of agent `agentId`, or throws `404 run_not_found` (also for another agent's run). */
export async function requireRun(db: Db, agentId: string, runId: string): Promise<RunRow> {
  const [row] = await db.select().from(runs).where(and(eq(runs.id, runId), eq(runs.agentId, agentId)));
  if (!row) {
    throw new HathError(404, "run_not_found", `run ${runId} not found for agent ${agentId}`);
  }
  return row;
}

/** BRIDGE: removed once both apps read /thread (see tracked cleanup). Where a run page resumes: runs strictly older than this `(started_at, id)`. */
export type RunCursor = { startedAt: Date; id: string };

/**
 * BRIDGE: removed once both apps read /thread (see tracked cleanup).
 * listRuns returns up to `limit` of an agent's runs, newest first by `(started_at, id)`,
 * strictly older than `before` when given. The cursor carries `started_at` at millisecond
 * precision, as the API does; runs of one agent start far further apart than that. Served
 * by `runs_agent_id_started_at_idx`.
 */
export async function listRuns(db: Db, agentId: string, opts: { limit: number; before?: RunCursor }): Promise<RunRow[]> {
  return db
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.agentId, agentId),
        opts.before === undefined
          ? undefined
          : or(
              lt(runs.startedAt, opts.before.startedAt),
              and(eq(runs.startedAt, opts.before.startedAt), lt(runs.id, opts.before.id)),
            ),
      ),
    )
    .orderBy(desc(runs.startedAt), desc(runs.id))
    .limit(opts.limit);
}

/**
 * BRIDGE: removed once both apps read /thread (see tracked cleanup).
 * loadRunRecords builds the API run for each of `rows` (all of agent `agentId`): usage
 * summed from `response` rows (`agent_logs_run_id_idx`), counts from {@link runCounts}
 * (the same numbers `run_activity` streams), and the derived outcome
 * and `activity_trimmed`.
 */
export async function loadRunRecords(db: Db, agentId: string, rows: RunRow[]): Promise<RunRecord[]> {
  if (rows.length === 0) {
    return [];
  }
  const ids = rows.map((row) => row.id);
  const [[watch], activity, [oldest], counts] = await Promise.all([
    db.select({ since: watches.since }).from(watches).where(eq(watches.agentId, agentId)),
    db
      .select({
        runId: agentLogs.runId,
        rows: sql<number>`count(*)::int`,
        calls: sql<number>`(count(*) filter (where ${agentLogs.event} = 'response'))::int`,
        input: sql<number>`coalesce(sum((${agentLogs.payload}->'usage'->>'input_tokens')::float8) filter (where ${agentLogs.event} = 'response'), 0)::float8`,
        output: sql<number>`coalesce(sum((${agentLogs.payload}->'usage'->>'output_tokens')::float8) filter (where ${agentLogs.event} = 'response'), 0)::float8`,
        cacheWrite: sql<number>`coalesce(sum((${agentLogs.payload}->'usage'->>'cache_creation_input_tokens')::float8) filter (where ${agentLogs.event} = 'response'), 0)::float8`,
        cacheRead: sql<number>`coalesce(sum((${agentLogs.payload}->'usage'->>'cache_read_input_tokens')::float8) filter (where ${agentLogs.event} = 'response'), 0)::float8`,
      })
      .from(agentLogs)
      .where(inArray(agentLogs.runId, ids))
      .groupBy(agentLogs.runId),
    db.select({ at: min(agentLogs.createdAt) }).from(agentLogs).where(eq(agentLogs.agentId, agentId)),
    Promise.all(ids.map((id) => runCounts(db, id))),
  ]);
  const byRun = new Map(activity.map((row) => [row.runId, row]));
  return rows.map((row, index) => {
    const stats = byRun.get(row.id);
    const usage: RunUsage = {
      calls: stats?.calls ?? 0,
      input_tokens: stats?.input ?? 0,
      output_tokens: stats?.output ?? 0,
      cache_write: stats?.cacheWrite ?? 0,
      cache_read: stats?.cacheRead ?? 0,
    };
    return {
      id: row.id,
      agent_id: row.agentId,
      started_at: row.startedAt.toISOString(),
      ended_at: row.endedAt?.toISOString() ?? null,
      outcome: runOutcome(row, watch?.since ?? null),
      error: row.error,
      usage,
      counts: counts[index]!,
      activity_trimmed: isActivityTrimmed({
        endedAt: row.endedAt,
        activityRows: stats?.rows ?? 0,
        oldestActivityAt: oldest?.at ?? null,
      }),
    };
  });
}

/**
 * BRIDGE: removed once both apps read /thread (see tracked cleanup).
 * loadRunEntries is a run's whole timeline. Messages are those it received (stamped with the
 * run, to the agent) plus those its agent sent between the run's start and end, or now while it
 * runs (sent): by time, not by the send tool's `message_id`, so they remain when the activity has
 * aged out. Turns are the run's `response` rows, each call paired by `tool_use_id` with its
 * `tool_result` row, cut to {@link TOOL_RESULT_MAX_CHARS}. See `orderEntries` for the order.
 */
export async function loadRunEntries(db: Db, run: RunRow): Promise<RunEntry[]> {
  const received = and(eq(messages.runId, run.id), eq(messages.toAgentId, run.agentId));
  const [messageRows, responses, results] = await Promise.all([
    db
      .select()
      .from(messages)
      .where(
        or(
          received,
          and(
            eq(messages.fromAgentId, run.agentId),
            sql`${messages.toAgentId} is distinct from ${run.agentId}`,
            sql`${messages.createdAt} >= ${run.startedAt.toISOString()}::timestamptz`,
            sql`${messages.createdAt} <= coalesce(${run.endedAt?.toISOString() ?? null}::timestamptz, now())`,
          ),
        ),
      )
      .orderBy(asc(messages.seq)),
    db
      .select()
      .from(agentLogs)
      .where(and(eq(agentLogs.runId, run.id), eq(agentLogs.event, "response")))
      .orderBy(asc(agentLogs.createdAt), asc(agentLogs.id)),
    db.execute<{ id: string; tool_use_id: string; is_error: boolean; chars: number; head: string }>(sql`
      select id,
        payload->>'tool_use_id' as tool_use_id,
        (payload->>'is_error') = 'true' as is_error,
        char_length(coalesce(payload->>'content', '')) as chars,
        left(coalesce(payload->>'content', ''), ${TOOL_RESULT_MAX_CHARS}) as head
      from agent_logs
      where run_id = ${run.id} and event = 'tool_result'
    `),
  ]);
  const byUse = new Map<string, ToolResultRow>(
    results.map((row) => [
      row.tool_use_id,
      { logId: row.id, result: toToolCallResult({ head: row.head, chars: row.chars, isError: row.is_error }) },
    ]),
  );
  const records = messageRows.map(toMessageRecord);
  return orderEntries(
    records.map((message, index) => ({
      at: message.created_at,
      type: "message" as const,
      direction: messageRows[index]!.toAgentId === run.agentId ? ("received" as const) : ("sent" as const),
      message,
    })),
    responses.map((row) => toTurnEntry(row, byUse)),
  );
}
