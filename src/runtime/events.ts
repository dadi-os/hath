/**
 * In-process pub/sub for runtime events (messages, runs, agent changes).
 * A listener that throws is logged and skipped, so a broken subscriber cannot take down a run.
 */

import type { AgentIcon } from "../agent-icon.js";
import type { AgentPresence, MessageKind, RunCounts } from "../types/domain.js";
import type { RuntimeLog } from "./engine.js";

export type RuntimeEvent =
  | {
      type: "message";
      agent_id: string;
      from_agent_id: string | null;
      to_agent_id: string | null;
      content: string;
      seq: number;
      /** Left out on a message someone wrote: `notice` for hath's word, `reminder` for a reminder firing. */
      kind?: MessageKind;
      at: string;
    }
  /** Ankur read `agent_id`'s thread through `read_seq`, on any device. */
  | { type: "thread_read"; agent_id: string; read_seq: number; unread: number; at: string }
  /** BRIDGE: removed once both apps read /thread (see tracked cleanup). A run began: the agent took up an arrival (see engine.ts). */
  | { type: "run_started"; agent_id: string; run_id: string; at: string }
  /** BRIDGE: removed once both apps read /thread (see tracked cleanup). A run ended; `outcome` is `waiting` (the agent watches a task or agent), `yielded`, or `failed`. */
  | { type: "run_ended"; agent_id: string; run_id: string; outcome: "waiting" | "yielded" | "failed"; at: string }
  /** An agent's presence changed (see presence.ts); at most once a second per agent, only when it differs from the last sent. */
  | { type: "agent_presence"; agent_id: string; presence: AgentPresence; at: string }
  /**
   * A working agent's model call is thinking: `text` is the tail of the call's summarized thinking so
   * far (see presence-feed.ts ThoughtFeed); `step` counts the run's model calls from 1. At most four a second per agent.
   */
  | {
      type: "agent_thought";
      agent_id: string;
      /** BRIDGE: removed once both apps read /thread (see tracked cleanup). */
      run_id: string;
      step: number;
      /** The tail of the step's thinking, one line, at most 280 characters. */
      text: string;
      /** The step's whole summarized thinking so far, its newest 32 KB. */
      thinking: string;
      /** 1, 2, 3 … per step; a newer seq replaces what a client holds. */
      seq: number;
      /** Present on the first event after a retried model call started the step over. */
      reset?: true;
      at: string;
    }
  /** BRIDGE: removed once both apps read /thread (see tracked cleanup). A running run did more; sent at most once a second per run, with its current counts. */
  | { type: "run_activity"; agent_id: string; run_id: string; counts: RunCounts }
  /** An agent's work changed (see work-feed.ts): clients refetch the thread's newest page and the open work block. */
  | { type: "work_changed"; agent_id: string; at: string }
  /** A router run began; `run_id` ties it to its `router_finished` or `router_failed`, and runs can overlap. */
  | { type: "router_started"; run_id: string; at: string }
  | { type: "router_finished"; run_id: string; at: string }
  | { type: "router_failed"; run_id: string; message: string; at: string }
  /** A scheduled message was created, edited, cancelled, delivered or advanced; the event names no schedule, so clients refetch the lists they show. */
  | { type: "schedules_changed"; at: string }
  /** The browsers or terminals an agent is remembered to use changed, so `sessions` on GET /agents is out of date. */
  | { type: "sessions_changed"; at: string }
  | {
      type: "agent_spawned";
      agent_id: string;
      parent_agent_id: string | null;
      name: string;
      /** The icon its creator chose (see agent-icon.ts). */
      icon: AgentIcon;
      at: string;
    }
  | {
      type: "agent_modified";
      agent_id: string;
      name: string;
      active: boolean;
      /** Its icon after the change. */
      icon: AgentIcon;
      at: string;
    }
  | {
      type: "device_command";
      command_id: string;
      node_name: string;
      tool: string;
      args: Record<string, unknown>;
      at: string;
    };

type Listener = (event: RuntimeEvent) => void;

/** In-process fan-out of runtime events to SSE subscribers; a throwing listener is logged, not propagated. */
export class EventBus {
  constructor(private readonly log: RuntimeLog) {}

  private readonly listeners = new Set<Listener>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: RuntimeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.log.error({ event: event.type, error: message }, "runtime event listener failed");
      }
    }
  }
}
