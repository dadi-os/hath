/**
 * What is a notification. One rule for every client: a message an agent wrote to Ankur. Nothing
 * else notifies: hath's reports and reminder firings go to agents, and presence, thoughts and work are
 * live state a client already shows. Clients deliver it their own way (Thaali's native
 * notification, the iPhone's push) and clear it when the thread is read.
 */

import type { EventBus, RuntimeEvent } from "./events.js";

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

/** The notification a runtime event is, or null when it is not one. */
export function notificationOf(event: RuntimeEvent): Extract<RuntimeEvent, { type: "notification" }> | null {
  if (event.type !== "message" || event.from_agent_id === null || event.to_agent_id !== null || event.kind !== undefined) {
    return null;
  }
  const text = previewOf(event.content);
  if (text === "") {
    return null;
  }
  return { type: "notification", id: `${event.agent_id}:${event.seq}`, agent_id: event.agent_id, seq: event.seq, text, at: event.at };
}

/** Emit a `notification` event for each runtime event that is one. Returns the unsubscribe. */
export function startNotifications(events: EventBus): () => void {
  return events.subscribe((event) => {
    const notification = notificationOf(event);
    if (notification) {
      events.emit(notification);
    }
  });
}
