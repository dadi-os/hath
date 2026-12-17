/** Stopping an agent: end its work, hold what is queued for it, halt its helper tasks. */

import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { helperSteers } from "../db/schema.js";
import type { NasClient } from "../nas/client.js";
import { parseTaskAddress } from "../tools/helper/tasks.js";
import { recordActivity } from "./activity.js";
import type { Interrupts } from "./interrupts.js";
import { clearWatch } from "./watches.js";

export type StopDeps = { db: Db; nas: NasClient; interrupts: Interrupts };

/** What a stop did (the body of `POST /agents/:id/stop`). */
export type StopResult = {
  /** The helper tasks halted, as task addresses such as `task/browser/3`. */
  stopped_tasks: string[];
  /** Tasks that could not be halted, never skipped silently. */
  halt_failed: { task: string; error: string }[];
};

/**
 * stopAgent ends `agentId`'s running loop at once (the model call in flight is cancelled and no
 * further tool call runs), drops every pass already queued for it, halts every terminal task it
 * steered that Nas reports working (a browser run is interrupted through its interrupt route, and its report is dropped when it arrives: a stopped agent is not woken by it), and drops its watch, so nothing already addressed to it
 * restarts it: only something new does. Its reminders stay as they are.
 */
export async function stopAgent(deps: StopDeps, agentId: string, by: string): Promise<StopResult> {
  deps.interrupts.stop(agentId);
  deps.interrupts.hold(agentId);
  await clearWatch(deps.db, agentId);
  const steered = await deps.db.select({ task: helperSteers.task }).from(helperSteers).where(eq(helperSteers.agentId, agentId));
  const working = steered.length === 0 ? new Set<string>() : new Set((await deps.nas.listTasks()).filter((task) => task.status === "working").map((task) => task.task));
  const live = steered.map((row) => row.task).filter((task) => working.has(task));
  const results = await Promise.allSettled(
    live.map(async (task) => {
      const address = parseTaskAddress(task);
      if (address === null) {
        throw new Error(`${task} is not a task address`);
      }
      if (address.kind === "browser") {
        const interrupted = await deps.nas.interruptBrowserRun(address.id);
        await deps.db.delete(helperSteers).where(eq(helperSteers.task, task));
        return interrupted;
      }
      return deps.nas.haltTask(address.kind, address.id);
    }),
  );
  const stopped: string[] = [];
  const failed: { task: string; error: string }[] = [];
  results.forEach((result, index) => {
    const task = live[index]!;
    if (result.status === "fulfilled") {
      stopped.push(task);
    } else {
      failed.push({ task, error: result.reason instanceof Error ? result.reason.message : String(result.reason) });
    }
  });
  await recordActivity(deps.db, { agentId, kind: "stop", subject: agentId, digest: `stopped by ${by}` });
  return { stopped_tasks: stopped, halt_failed: failed };
}
