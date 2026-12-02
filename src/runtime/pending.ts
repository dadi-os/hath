/** What an agent is waiting on: asks an agent may still answer and helper tasks still working. */

import { and, eq, gte, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { helperSteers, messages, runs, watches } from "../db/schema.js";
import type { NasClient } from "../nas/client.js";

/** The agents the agent asked that may still answer, and the helper tasks it steered that are working. */
export type PendingItems = { asks: string[]; tasks: string[] };

/**
 * mayStillAnswer is true while the agent asked at `askAt` can yet reply: it is running now, it
 * waits on something of its own, or it has not finished a run since the ask. An agent that has
 * run since, and is idle with nothing pending, has already decided not to answer, so waiting on
 * it again is waiting on nothing (the same rule as a helper task that is no longer working).
 */
async function mayStillAnswer(db: Db, agentId: string, askAt: Date): Promise<boolean> {
  const running = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.agentId, agentId), isNull(runs.endedAt))).limit(1);
  const waiting = await db.select({ agentId: watches.agentId }).from(watches).where(eq(watches.agentId, agentId)).limit(1);
  const since = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.agentId, agentId), isNotNull(runs.endedAt), gte(runs.startedAt, askAt)))
    .limit(1);
  return running.length > 0 || waiting.length > 0 || since.length === 0;
}

/**
 * openAsks is, for each agent `agentId` has messaged, its newest message to that agent when
 * nothing from that agent has reached it since and the message was no reply: a message is a
 * reply when one from its recipient arrived in the run that sent it.
 */
export async function openAsks(db: Db, agentId: string): Promise<{ to: string; at: Date }[]> {
  const rows = await db.execute<{ to: string; at: string | Date }>(sql`
    with last_out as (
      select distinct on (to_agent_id) to_agent_id, seq, created_at
      from ${messages}
      where from_agent_id = ${agentId} and to_agent_id is not null and to_agent_id <> ${agentId} and kind = 'message'
      order by to_agent_id, seq desc
    )
    select o.to_agent_id as "to", o.created_at as "at"
    from last_out o
    where not exists (
      select 1 from ${messages} i
      where i.from_agent_id = o.to_agent_id and i.to_agent_id = ${agentId} and i.seq > o.seq
    )
    and not exists (
      select 1 from ${messages} i
      join ${runs} r on r.id = i.run_id
      where i.from_agent_id = o.to_agent_id and i.to_agent_id = ${agentId} and r.agent_id = ${agentId}
        and r.started_at <= o.created_at and (r.ended_at is null or r.ended_at >= o.created_at)
    )
    order by o.seq
  `);
  return rows.map((row) => ({ to: row.to, at: new Date(row.at) }));
}

/**
 * pendingItems reads the agent's open asks that may still be answered and, when it ever steered
 * helpers, their state in Nas; a Nas that cannot be read is an error, not an empty answer.
 */
export async function pendingItems(db: Db, nas: NasClient, agentId: string): Promise<PendingItems> {
  const asks: string[] = [];
  for (const ask of await openAsks(db, agentId)) {
    if (await mayStillAnswer(db, ask.to, ask.at)) {
      asks.push(ask.to);
    }
  }
  const steered = await db.select({ task: helperSteers.task }).from(helperSteers).where(eq(helperSteers.agentId, agentId));
  if (steered.length === 0) {
    return { asks, tasks: [] };
  }
  const working = new Set((await nas.listTasks()).filter((task) => task.status === "working").map((task) => task.task));
  return { asks, tasks: steered.map((row) => row.task).filter((task) => working.has(task)) };
}

/** pendingTargets is every pending item as a watch target: agent ids, then task addresses. */
export function pendingTargets(pending: PendingItems): string[] {
  return [...pending.asks, ...pending.tasks];
}
