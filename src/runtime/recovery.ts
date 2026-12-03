/**
 * Boot recovery for work a Hath restart cut short. Work state (locks, interrupts, windows) lives
 * in memory, so a deploy, reboot or crash ends every agent's work without a word. What survives is
 * `agents.handled_seq`: at boot, an agent with messages past it was working, or about to.
 *
 * An agent that logged nothing since the first of those messages (no model call had returned) is
 * simply queued again, so it reads what reached it. Anything further along is never replayed: a
 * click or submit may already have happened, so its cut work gets a `pass_failed` row and the
 * agent a notice from hath naming its last step, which wakes it to check its log and carry on.
 * That notice goes only when the last step falls inside `[runtime].recovery_window_minutes` of
 * boot: work that died long before the restart is stale, and reporting it would restart work
 * nobody is waiting on.
 */

import { randomUUID } from "node:crypto";
import { formatISO } from "date-fns";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agentLogs, agents } from "../db/schema.js";
import type { DwarResponseBlock } from "../types/domain.js";
import type { DeliverDeps } from "./deliver.js";
import type { RuntimeLog } from "./engine.js";
import { rewake } from "./rewake.js";

/** Why work the restart cut short ended, as its `pass_failed` row records it. */
const RESTART_ERROR = "interrupted by a hath restart";

/**
 * lastStep describes where the agent stopped: a tool it had started
 * whose result was never recorded, or the last tool that did finish.
 */
export async function lastStep(db: Db, agentId: string): Promise<string> {
  const [last] = await db
    .select({ event: agentLogs.event, payload: agentLogs.payload, createdAt: agentLogs.createdAt })
    .from(agentLogs)
    .where(and(eq(agentLogs.agentId, agentId), inArray(agentLogs.event, ["response", "tool_result"])))
    .orderBy(desc(agentLogs.createdAt))
    .limit(1);
  if (!last) {
    throw new Error(`agent ${agentId} has no log rows to describe`);
  }
  const at = formatISO(last.createdAt);
  if (last.event === "tool_result") {
    return `Your last finished step was ${String(last.payload.name)} at ${at}.`;
  }
  const started = (last.payload.content as DwarResponseBlock[])
    .filter((block) => block.type === "tool_use")
    .map((block) => block.name);
  if (started.length === 0) {
    return `You were mid-thought at ${at}.`;
  }
  return `You had started ${started.join(", ")} at ${at} and no result was recorded, so that may or may not have run.`;
}

/** An agent whose messages past `handled_seq` the restart left unhandled. */
type Unhandled = {
  agent_id: string;
  active: boolean;
  /** The newest unhandled message. */
  last_seq: number;
  /** The agent's newest log row since the first unhandled message, or null when it logged none. */
  last_logged_at: Date | null;
};

/**
 * recoverInterruptedWork runs once at boot, before anything else starts an agent: it queues
 * again the agents a restart caught before their first step, records the cut work of the others
 * as failed, and tells each one caught recently where it stopped.
 */
export async function recoverInterruptedWork(deps: DeliverDeps & { log: RuntimeLog; recoveryWindowMinutes: number }): Promise<void> {
  const rows = await deps.db.execute<{ agent_id: string; active: boolean; last_seq: string | number; last_logged_at: string | Date | null }>(sql`
    with unhandled as (
      select a.id, a.active, max(m.seq) as last_seq, min(m.created_at) as first_at
      from ${agents} a
      join messages m on m.to_agent_id = a.id and m.seq > a.handled_seq
      group by a.id, a.active
    )
    select u.id as agent_id, u.active, u.last_seq,
      (select max(l.created_at) from agent_logs l
        where l.agent_id = u.id and l.event in ('response', 'tool_result') and l.created_at >= u.first_at) as last_logged_at
    from unhandled u
  `);
  const cut: Unhandled[] = rows.map((row) => ({
    agent_id: row.agent_id,
    active: row.active,
    last_seq: Number(row.last_seq),
    last_logged_at: row.last_logged_at === null ? null : new Date(row.last_logged_at),
  }));
  deps.log.info({ code: "work_unhandled", agents: cut.length }, "found the agents a restart left with unhandled messages");
  const cutoff = Date.now() - deps.recoveryWindowMinutes * 60_000;
  for (const agent of cut) {
    if (agent.active && agent.last_logged_at === null) {
      deps.log.info({ code: "work_resumed", agent_id: agent.agent_id }, "restart cut work before its first step; queueing it again");
      deps.enqueue(agent.agent_id, agent.last_seq);
      continue;
    }
    await deps.db.update(agents).set({ handledSeq: sql`greatest(${agents.handledSeq}, ${agent.last_seq})` }).where(eq(agents.id, agent.agent_id));
    if (agent.last_logged_at === null) {
      continue;
    }
    await deps.db.insert(agentLogs).values({
      id: randomUUID(),
      agentId: agent.agent_id,
      event: "pass_failed",
      payload: { error: RESTART_ERROR },
      createdAt: agent.last_logged_at,
    });
    if (!agent.active) {
      continue;
    }
    if (agent.last_logged_at.getTime() < cutoff) {
      deps.log.info({ code: "work_stale", agent_id: agent.agent_id, last_at: agent.last_logged_at }, "restart found work that stopped long before it; not reporting it");
      continue;
    }
    deps.log.warn({ code: "work_interrupted", agent_id: agent.agent_id }, "restart cut work short");
    await rewake(deps, agent.agent_id, {
      content: `Hath restarted while you were working, so you stopped before finishing. ${await lastStep(deps.db, agent.agent_id)} Check get_logs before redoing anything: a step may already have taken effect.`,
      notice: "work_interrupted",
    });
  }
}
