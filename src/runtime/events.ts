/**
 * In-process pub/sub for runtime events (messages, work, agent changes).
 * A listener that throws is logged and skipped, so a broken subscriber cannot take down an agent's work.
 */

import type { AgentIcon } from "../agent-icon.js";
import type { AgentPresence, MessageKind } from "../types/domain.js";
import type { RuntimeLog } from "./engine.js";

/**
 * A notification as clients get it. `id` is stable per thing notified about, so a repeat is shown once. `text` is plain and
 * stays on the mesh: the push carries none of it. A `message` is titled by the client with its agent's name.
 */
export type NotificationEvent = { type: "notification"; id: string; text: string; at: string } & (
  | { kind: "message"; agent_id: string; seq: number }
  | { kind: "agent_error"; agent_id: string; title: string }
  | { kind: "route_failed"; title: string }
  | { kind: "plan_soon"; plan_id: string; starts_at: string; title: string }
);

export type RuntimeEvent =
  | {
      type: "message";
      agent_id: string;
      from_agent_id: string | null;
      to_agent_id: string | null;
      content: string;
      seq: number;
      /** Left out on a message someone wrote: a report kind for hath's word, `reminder` for a reminder firing. */
      kind?: MessageKind;
      at: string;
    }
  /** Ankur read `agent_id`'s thread through `read_seq`, on any device. */
  | { type: "thread_read"; agent_id: string; read_seq: number; unread: number; at: string }
  /** Something Ankur should hear about (see notifications.ts). Hath decides this once, for every client. */
  | NotificationEvent
  /** An agent's pass failed with an error it had not already reported. */
  | { type: "agent_failed"; agent_id: string; at: string }
  /** A plan Ankur has not declined starts shortly (see plan-alerts.ts). */
  | { type: "plan_soon"; plan_id: string; title: string; place: string | null; starts_at: string; at: string }
  /** An agent's presence changed (see presence.ts); at most once a second per agent, only when it differs from the last sent. */
  | { type: "agent_presence"; agent_id: string; presence: AgentPresence; at: string }
  /**
   * A working agent's model call is thinking: `text` is the tail of the call's summarized thinking so
   * far (see presence-feed.ts ThoughtFeed); `step` numbers the agent's model calls and never repeats while Hath runs. At most four a second per agent.
   */
  | {
      type: "agent_thought";
      agent_id: string;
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
  /** An agent's work changed (see work-feed.ts): clients refetch the thread's newest page. */
  | { type: "work_changed"; agent_id: string; at: string }
  /** The router began routing what Ankur said; it routes one utterance at a time, so the next router event ends this one. */
  | { type: "router_started"; at: string }
  | { type: "router_finished"; at: string }
  | { type: "router_failed"; message: string; at: string }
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
