/** BRIDGE: removed once both apps read /thread (see tracked cleanup). Coalesced `run_activity` events: a running run reports its counts at most once a second. */

import type { Db } from "../db/client.js";
import { runCounts } from "../db/runs.js";
import type { EventBus } from "./events.js";
import type { RuntimeLog } from "./engine.js";

/** How often one run may emit `run_activity`. */
export const RUN_ACTIVITY_INTERVAL_MS = 1000;

/**
 * RunActivity turns the many log rows and messages a run produces into one `run_activity`
 * event per interval: the first touch starts a timer, touches while it runs fold into it, and
 * when it fires the run's counts are read and emitted.
 */
export class RunActivity {
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly db: Db,
    private readonly events: EventBus,
    private readonly log: RuntimeLog,
    private readonly intervalMs = RUN_ACTIVITY_INTERVAL_MS,
  ) {}

  /** touch notes that `runId` of `agentId` did something a client would show. */
  touch(agentId: string, runId: string): void {
    if (this.timers.has(runId)) {
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(runId);
      void this.emit(agentId, runId);
    }, this.intervalMs);
    timer.unref();
    this.timers.set(runId, timer);
  }

  /** stop drops a run's pending event, as the run ended. */
  stop(runId: string): void {
    const timer = this.timers.get(runId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(runId);
    }
  }

  private async emit(agentId: string, runId: string): Promise<void> {
    try {
      const counts = await runCounts(this.db, runId);
      this.events.emit({ type: "run_activity", agent_id: agentId, run_id: runId, counts });
    } catch (err) {
      this.log.error({ err, agentId, runId, code: "run_activity_failed" }, "reading a run's counts failed");
    }
  }
}
