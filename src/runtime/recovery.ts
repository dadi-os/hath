/**
 * Boot recovery for runs a Hath restart cut short. Run state (locks, interrupts, windows) lives
 * in memory, so a deploy, reboot or crash ends every running run without a word; its row is
 * still open at boot. Each is closed with an error, then:
 *
 * A run that logged nothing (no model call had returned) is simply queued again, so the agent
 * reads what started it. Anything further along is never replayed: a click or submit may already
 * have happened, so the agent gets a notice from hath naming its last step, which wakes it to
 * check its log and carry on. That notice goes only when the run's last step falls inside
 * `[runtime].recovery_window_minutes` of boot: a run that died long before the restart is stale,
 * and reporting it would restart work nobody is waiting on.
 */

import { formatISO } from "date-fns";
import { desc, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agentLogs, agents } from "../db/schema.js";
import { closeInterruptedRuns } from "../db/runs.js";
import type { DwarResponseBlock } from "../types/domain.js";
import type { DeliverDeps } from "./deliver.js";
import type { RuntimeLog } from "./engine.js";
import { rewake } from "./rewake.js";

/** Why a run the restart cut short ended, as its row records it. */
const RESTART_ERROR = "interrupted by a hath restart";

/**
 * lastStep describes where the agent stopped: a tool it had started
 * whose result was never recorded, or the last tool that did finish.
 */
export async function lastStep(db: Db, agentId: string): Promise<string> {
  const [last] = await db
    .select({ event: agentLogs.event, payload: agentLogs.payload, createdAt: agentLogs.createdAt })
    .from(agentLogs)
    .where(eq(agentLogs.agentId, agentId))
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

/**
 * recoverInterruptedRuns runs once at boot, before anything else starts an agent: it closes the
 * runs the restart left open, queues again those that had not logged a step, and tells each
 * agent caught mid-run, recently, where it stopped.
 */
export async function recoverInterruptedRuns(deps: DeliverDeps & { log: RuntimeLog; recoveryWindowMinutes: number }): Promise<void> {
  const closed = await closeInterruptedRuns(deps.db, RESTART_ERROR);
  deps.log.info({ code: "runs_closed", runs: closed.length }, "closed the runs a restart left open");
  if (closed.length === 0) {
    return;
  }
  const rows = await deps.db.select({ id: agents.id, active: agents.active }).from(agents).where(inArray(agents.id, closed.map((run) => run.agent_id)));
  const active = new Set(rows.filter((row) => row.active).map((row) => row.id));
  const cutoff = Date.now() - deps.recoveryWindowMinutes * 60_000;
  for (const run of closed) {
    if (!active.has(run.agent_id)) {
      continue;
    }
    if (run.last_logged_at === null) {
      deps.log.info({ code: "run_resumed", agent_id: run.agent_id, run_id: run.id }, "restart cut a run before its first step; queueing it again");
      deps.enqueue(run.agent_id, run.opened_by_message_id);
      continue;
    }
    if (run.last_logged_at.getTime() < cutoff) {
      deps.log.info({ code: "run_stale", agent_id: run.agent_id, run_id: run.id, last_at: run.last_logged_at }, "restart found a run that stopped long before it; not reporting it");
      continue;
    }
    deps.log.warn({ code: "run_interrupted", agent_id: run.agent_id, run_id: run.id }, "restart cut a run short");
    await rewake(deps, run.agent_id, {
      content: `Hath restarted during your run, so it stopped before finishing. ${await lastStep(deps.db, run.agent_id)} Check get_logs before redoing anything: a step may already have taken effect.`,
      notice: "run_interrupted",
    });
  }
}
