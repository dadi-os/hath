/**
 * What is a notification. One rule for every client, four things: a message an agent wrote to Ankur, an agent's work
 * failing, something he said that could not be routed, and a plan about to start. Nothing else notifies: hath's reports
 * and reminder firings go to agents, and presence, thoughts and work are live state a client already shows. Clients
 * deliver it their own way (Thaali's toast or native notification, the iPhone's push).
 */

import type { EventBus, NotificationEvent, RuntimeEvent } from "./events.js";

/** The longest preview a notification carries. */
export const PREVIEW_MAX = 200;

/**
 * The plain-text preview of a message: markdown marks dropped, links and code reduced to their text,
 * whitespace collapsed to single spaces, cut at `PREVIEW_MAX` with an ellipsis. Empty when nothing is left.
 */
export function previewOf(content: string): string {
  const plain = content
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/(\*\*|__|~~|[*_`])/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= PREVIEW_MAX) {
    return plain;
  }
  return `${plain.slice(0, PREVIEW_MAX - 1).trimEnd()}…`;
}

/** How many notifications that are not messages are kept for a client to read back by id. */
const RECENT_MAX = 100;

/** The notification a runtime event is, or null when it is not one. */
export function notificationOf(event: RuntimeEvent): NotificationEvent | null {
  switch (event.type) {
    case "message": {
      if (event.from_agent_id === null || event.to_agent_id !== null || event.kind !== undefined) {
        return null;
      }
      const text = previewOf(event.content);
      return text === "" ? null : { type: "notification", kind: "message", id: `${event.agent_id}:${event.seq}`, agent_id: event.agent_id, seq: event.seq, text, at: event.at };
    }
    case "agent_failed":
      return { type: "notification", kind: "agent_error", id: `error:${event.agent_id}:${event.at}`, agent_id: event.agent_id, title: event.agent_id, text: "Stopped on an error. Its thread shows where.", at: event.at };
    case "router_failed":
      return { type: "notification", kind: "route_failed", id: `route:${event.at}`, title: "Dadi could not route that", text: previewOf(event.message), at: event.at };
    case "plan_soon": {
      const minutes = Math.max(1, Math.ceil((Date.parse(event.starts_at) - Date.parse(event.at)) / 60_000));
      const text = [`Starts in ${minutes} min`, event.place].filter(Boolean).join(" · ");
      // Seconds, not ISO text: the id is also the APNs collapse id, which takes 64 bytes.
      return { type: "notification", kind: "plan_soon", id: `plan:${event.plan_id}:${Math.floor(Date.parse(event.starts_at) / 1000)}`, plan_id: event.plan_id, starts_at: event.starts_at, title: event.title, text, at: event.at };
    }
    default:
      return null;
  }
}

export type Notifications = {
  /** A recent notification that is not a message, for the iPhone to read the words of what was pushed to it. */
  find(id: string): NotificationEvent | null;
  stop(): void;
};

/** Emit a `notification` event for each runtime event that is one. */
export function startNotifications(events: EventBus): Notifications {
  const recent = new Map<string, NotificationEvent>();
  const stop = events.subscribe((event) => {
    const notification = notificationOf(event);
    if (!notification) {
      return;
    }
    if (notification.kind !== "message") {
      recent.set(notification.id, notification);
      if (recent.size > RECENT_MAX) {
        recent.delete(recent.keys().next().value as string);
      }
    }
    events.emit(notification);
  });
  return { find: (id) => recent.get(id) ?? null, stop };
}
