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

/** How often one agent may emit `agent_thought`. */
export const THOUGHT_INTERVAL_MS = 1000;

/** The most characters of thinking one `agent_thought` carries: the head of the step's so far. */
export const THOUGHT_CHARS = 280;

/**
 * thoughtHead is the start of `thinking` on one line: all of it while it fits in
 * {@link THOUGHT_CHARS}, else its first words up to that cap (cut at the last space inside it, or
 * hard at the cap for a single longer word), with no ellipsis added; clients truncate it to their
 * own line. `capped` is true once the cap is reached: the head can no longer change. Null when
 * there is no text yet.
 */
export function thoughtHead(thinking: string): { text: string; capped: boolean } | null {
  const line = thinking.replace(/\s+/g, " ").trim();
  if (line === "") {
    return null;
  }
  if (line.length <= THOUGHT_CHARS) {
    return { text: line, capped: false };
  }
  const space = line.lastIndexOf(" ", THOUGHT_CHARS);
  return { text: space > 0 ? line.slice(0, space) : line.slice(0, THOUGHT_CHARS), capped: true };
}

/** One agent's model call in flight, as its thoughts go out; the handle its hooks report through. */
export type ThoughtStep = {
  agentId: string;
  wakeId: string;
  step: number;
  thinking: string;
  timer: NodeJS.Timeout | undefined;
  /** The text last sent for this step, so an unchanged head is not sent again. */
  sent: string | undefined;
  /** The head reached its cap: nothing more of this attempt's thinking is kept or sent. */
  capped: boolean;
};

/**
 * ThoughtFeed sends `agent_thought` events while an agent's model call streams its summarized
 * thinking: each carries the head of the step's thinking so far (see thoughtHead), so its visible
 * start never slides; at most one per agent per interval, leading and trailing, and only when the
 * head changed, so once it reaches its cap the step sends nothing more. `step` counts the wake's model
 * calls from 1, and each step starts a new head. Nothing is stored: the step's thinking is written
 * whole with its response row, as before. A call that ends drops its pending event, so a finished
 * step never sends a late thought; a retried attempt starts its head again.
 */
export class ThoughtFeed {
  private readonly steps = new Map<string, ThoughtStep>();
  private readonly lastSent = new Map<string, number>();
  private readonly wakeSteps = new Map<string, number>();

  constructor(
    private readonly events: EventBus,
    private readonly intervalMs = THOUGHT_INTERVAL_MS,
  ) {}

  /**
   * stepStarted begins `agentId`'s next model call in wake `wakeId` and returns its handle; a call
   * still settling (one a preempt cancelled) no longer counts. Every other method acts only while
   * its handle is the agent's current call.
   */
  stepStarted(agentId: string, wakeId: string): ThoughtStep {
    const previous = this.steps.get(agentId);
    if (previous !== undefined) {
      this.stepEnded(previous);
    }
    const number = (this.wakeSteps.get(wakeId) ?? 0) + 1;
    this.wakeSteps.set(wakeId, number);
    const step: ThoughtStep = { agentId, wakeId, step: number, thinking: "", timer: undefined, sent: undefined, capped: false };
    this.steps.set(agentId, step);
    return step;
  }

  /** thinking adds a delta of the call's summarized thinking and schedules an event. */
  thinking(step: ThoughtStep, delta: string): void {
    if (this.steps.get(step.agentId) !== step || step.capped) {
      return;
    }
    step.thinking += delta;
    if (step.timer !== undefined) {
      return;
    }
    const wait = Math.max(0, (this.lastSent.get(step.agentId) ?? -Infinity) + this.intervalMs - Date.now());
    step.timer = setTimeout(() => {
      step.timer = undefined;
      this.emit(step);
    }, wait);
    step.timer.unref();
  }

  /** retried voids what the failed attempt streamed: the call's text starts again. */
  retried(step: ThoughtStep): void {
    step.thinking = "";
    step.capped = false;
  }

  /** stepEnded drops the call and its pending event. */
  stepEnded(step: ThoughtStep): void {
    if (step.timer !== undefined) {
      clearTimeout(step.timer);
      step.timer = undefined;
    }
    if (this.steps.get(step.agentId) === step) {
      this.steps.delete(step.agentId);
    }
  }

  /** wakeEnded forgets a wake's step count. */
  wakeEnded(wakeId: string): void {
    this.wakeSteps.delete(wakeId);
  }

  private emit(step: ThoughtStep): void {
    if (this.steps.get(step.agentId) !== step) {
      return;
    }
    const head = thoughtHead(step.thinking);
    if (head === null) {
      return;
    }
    step.capped = head.capped;
    if (head.text === step.sent) {
      return;
    }
    const text = head.text;
    step.sent = text;
    this.lastSent.set(step.agentId, Date.now());
    this.events.emit({ type: "agent_thought", agent_id: step.agentId, wake_id: step.wakeId, step: step.step, text, at: new Date().toISOString() });
  }
}
