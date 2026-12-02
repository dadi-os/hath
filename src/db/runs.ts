/** Durable run rows, Hath's internal bookkeeping of its agents' work: written when a run starts, closed when it ends. */

import { eq, sql } from "drizzle-orm";
import type { Db } from "./client.js";
import { runs } from "./schema.js";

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
