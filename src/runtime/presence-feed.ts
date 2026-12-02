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
      case "run_ended":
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
export const THOUGHT_INTERVAL_MS = 250;

/** The most characters of thinking the `text` tail of one `agent_thought` carries. */
export const THOUGHT_CHARS = 280;

/** The most bytes (UTF-8) of a step's thinking that `agent_thought.thinking` and `in_flight.thinking` carry: the newest. */
export const THINKING_MAX_BYTES = 32 * 1024;

/**
 * thoughtTail is the last {@link THOUGHT_CHARS} characters of `thinking` on one line, cut at a word
 * boundary with a leading `…` when anything before it is left out; null when there is no text yet.
 */
export function thoughtTail(thinking: string): string | null {
  const line = thinking.replace(/\s+/g, " ").trim();
  if (line === "") {
    return null;
  }
  if (line.length <= THOUGHT_CHARS) {
    return line;
  }
  const tail = line.slice(-(THOUGHT_CHARS - 1));
  const space = tail.indexOf(" ");
  return `…${space >= 0 && space < 40 ? tail.slice(space + 1) : tail}`;
}

/** newestBytes is the end of `text` that fits in `max` UTF-8 bytes, cut at a character. */
export function newestBytes(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) {
    return text;
  }
  let kept = text.slice(-max);
  while (Buffer.byteLength(kept) > max) {
    kept = kept.slice(1);
  }
  return kept;
}

/** One agent's model call in flight, as its thoughts go out; the handle its hooks report through. */
export type ThoughtStep = {
  agentId: string;
  runId: string;
  step: number;
  startedAt: Date;
  /** The call's summarized thinking so far, the newest {@link THINKING_MAX_BYTES}. */
  thinking: string;
  /** The number of the step's last event, from 1; 0 before the first and after a retry. */
  seq: number;
  /** True from a retry until the next event, which tells clients to start the step again. */
  reset: boolean;
  timer: NodeJS.Timeout | undefined;
};

/** The step an agent has in flight, as a running work block's `in_flight` shows it. */
export type InFlightThought = { step: number; thinking: string; started_at: string };

/**
 * ThoughtFeed sends `agent_thought` events while an agent's model call streams its summarized
 * thinking: at most one per agent per interval, leading and trailing, so the newest text goes out.
 * Each carries the step's whole thinking so far (`thinking`, its newest 32 KB), a tail of it for
 * older clients (`text`, see thoughtTail), and `seq` from 1 per step; the first after a retried
 * attempt carries `reset: true` and `seq` 1. `step` counts the run's model calls from 1. Only the
 * call in flight is held, one buffer per agent, dropped when the call ends; its thinking is written
 * whole with its response row, as before. A call that ends drops its pending event, so a finished
 * step never sends a late thought.
 */
export class ThoughtFeed {
  private readonly steps = new Map<string, ThoughtStep>();
  private readonly lastSent = new Map<string, number>();
  private readonly runSteps = new Map<string, number>();

  constructor(
    private readonly events: EventBus,
    private readonly intervalMs = THOUGHT_INTERVAL_MS,
  ) {}

  /**
   * stepStarted begins `agentId`'s next model call in run `runId` and returns its handle; a call
   * still settling (one a preempt cancelled) no longer counts. Every other method acts only while
   * its handle is the agent's current call.
   */
  stepStarted(agentId: string, runId: string): ThoughtStep {
    const previous = this.steps.get(agentId);
    if (previous !== undefined) {
      this.stepEnded(previous);
    }
    const number = (this.runSteps.get(runId) ?? 0) + 1;
    this.runSteps.set(runId, number);
    const step: ThoughtStep = { agentId, runId, step: number, startedAt: new Date(), thinking: "", seq: 0, reset: false, timer: undefined };
    this.steps.set(agentId, step);
    return step;
  }

  /** thinking adds a delta of the call's summarized thinking and schedules an event. */
  thinking(step: ThoughtStep, delta: string): void {
    if (this.steps.get(step.agentId) !== step) {
      return;
    }
    step.thinking = newestBytes(step.thinking + delta, THINKING_MAX_BYTES);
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

  /** retried voids what the failed attempt streamed: the step starts again, and its next event says so. */
  retried(step: ThoughtStep): void {
    step.thinking = "";
    step.seq = 0;
    step.reset = true;
  }

  /** stepEnded drops the call, its buffer and its pending event. */
  stepEnded(step: ThoughtStep): void {
    if (step.timer !== undefined) {
      clearTimeout(step.timer);
      step.timer = undefined;
    }
    if (this.steps.get(step.agentId) === step) {
      this.steps.delete(step.agentId);
    }
  }

  /** runEnded forgets a run's step count. */
  runEnded(runId: string): void {
    this.runSteps.delete(runId);
  }

  /** current is the step `agentId` has in flight, or null when it has none (a work block's `in_flight`). */
  current(agentId: string): InFlightThought | null {
    const step = this.steps.get(agentId);
    return step === undefined ? null : { step: step.step, thinking: step.thinking, started_at: step.startedAt.toISOString() };
  }

  /** BRIDGE: removed once both apps read /thread (see tracked cleanup). inFlight is the step `agentId` has in flight in run `runId`, or null when it has none. */
  inFlight(agentId: string, runId: string): InFlightThought | null {
    const step = this.steps.get(agentId);
    if (step === undefined || step.runId !== runId) {
      return null;
    }
    return { step: step.step, thinking: step.thinking, started_at: step.startedAt.toISOString() };
  }

  private emit(step: ThoughtStep): void {
    if (this.steps.get(step.agentId) !== step) {
      return;
    }
    const text = thoughtTail(step.thinking);
    if (text === null) {
      return;
    }
    step.seq += 1;
    const reset = step.reset;
    step.reset = false;
    this.lastSent.set(step.agentId, Date.now());
    this.events.emit({
      type: "agent_thought",
      agent_id: step.agentId,
      run_id: step.runId,
      step: step.step,
      text,
      thinking: step.thinking,
      seq: step.seq,
      ...(reset ? { reset: true as const } : {}),
      at: new Date().toISOString(),
    });
  }
}
