/**
 * The `work_changed` events (docs/thread-api.md): an agent's work changed, so clients refetch the
 * thread's newest page and the open work block. At most one per agent per interval while it works,
 * and one at once when it goes idle.
 */

import type { EventBus } from "./events.js";

/** How often one working agent may emit `work_changed`. */
export const WORK_CHANGED_INTERVAL_MS = 1000;

/**
 * WorkFeed coalesces touches per agent: the first touch starts a timer, touches while it runs fold
 * into it, and when it fires one `work_changed` goes out. `idle` sends one at once and drops the
 * pending one, so the last event an agent's work sends is the one after it ended.
 */
export class WorkFeed {
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly events: EventBus,
    private readonly intervalMs = WORK_CHANGED_INTERVAL_MS,
  ) {}

  /** touch notes that `agentId`'s work changed: a row written, something reached it, work began. */
  touch(agentId: string): void {
    if (this.timers.has(agentId)) {
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(agentId);
      this.emit(agentId);
    }, this.intervalMs);
    timer.unref();
    this.timers.set(agentId, timer);
  }

  /** idle sends `agentId`'s `work_changed` now, as its work ended. */
  idle(agentId: string): void {
    const timer = this.timers.get(agentId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(agentId);
    }
    this.emit(agentId);
  }

  private emit(agentId: string): void {
    this.events.emit({ type: "work_changed", agent_id: agentId, at: new Date().toISOString() });
  }
}
