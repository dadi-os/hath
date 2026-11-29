/**
 * The `agent_presence` events: an agent's presence (see presence.ts) recomputed after anything that
 * can change it, at most once per agent per interval, and sent only when it differs from the last
 * one sent. `GET /agents` stays the source of truth; the stream has no replay.
 */

import type { AgentPresence } from "../types/domain.js";
import type { RuntimeLog } from "./engine.js";
import type { EventBus, RuntimeEvent } from "./events.js";

/** How often one agent may emit `agent_presence`. */
export const PRESENCE_INTERVAL_MS = 1000;

/**
 * PresenceFeed coalesces touches per agent into one recompute per interval: the first touch starts
 * a timer, touches while it runs fold into it, and when it fires `load` computes the presence, which
 * is emitted when it changed. It touches agents itself on the runtime events that can change
 * presence; the engine touches it on each step and tool start.
 */
export class PresenceFeed {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly sent = new Map<string, { key: string; presence: AgentPresence }>();
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly events: EventBus,
    private readonly load: (agentId: string) => Promise<AgentPresence>,
    private readonly log: RuntimeLog,
    private readonly intervalMs = PRESENCE_INTERVAL_MS,
  ) {}

  /** start follows the runtime events; idempotent. */
  start(): void {
    this.unsubscribe ??= this.events.subscribe((event) => {
      for (const agentId of this.touchedBy(event)) {
        this.touch(agentId);
      }
    });
  }

  /** close stops following events and drops pending recomputes. */
  close(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }

  /** touch notes that `agentId`'s presence may have changed. */
  touch(agentId: string): void {
    if (this.timers.has(agentId)) {
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(agentId);
      void this.emit(agentId);
    }, this.intervalMs);
    timer.unref();
    this.timers.set(agentId, timer);
  }

  /** The agents an event may change the presence of. */
  private touchedBy(event: RuntimeEvent): string[] {
    switch (event.type) {
      case "run_started":
      case "run_finished":
      case "run_failed":
      case "wake_ended":
      case "agent_spawned":
      case "agent_modified":
        return [event.agent_id];
      case "message":
        return [event.agent_id, event.from_agent_id, event.to_agent_id].filter((id): id is string => id !== null);
      case "sessions_changed":
        return [...this.sent].filter(([, last]) => last.presence.state === "waiting").map(([agentId]) => agentId);
      default:
        return [];
    }
  }

  private async emit(agentId: string): Promise<void> {
    try {
      const presence = await this.load(agentId);
      const key = JSON.stringify(presence);
      if (this.sent.get(agentId)?.key === key) {
        return;
      }
      this.sent.set(agentId, { key, presence });
      this.events.emit({ type: "agent_presence", agent_id: agentId, presence, at: new Date().toISOString() });
    } catch (err) {
      this.log.error({ err, agentId, code: "presence_failed" }, "computing an agent's presence failed");
    }
  }
}
