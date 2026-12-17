import assert from "node:assert/strict";
import { test } from "node:test";
import { EventBus, type RuntimeEvent } from "../src/runtime/events.js";
import { notificationOf, previewOf, startNotifications, PREVIEW_MAX } from "../src/runtime/notifications.js";
import { silentLog } from "./helpers.js";

const at = "2026-12-07T12:00:00.000Z";

function message(over: Partial<Extract<RuntimeEvent, { type: "message" }>>): RuntimeEvent {
  return { type: "message", agent_id: "finance-specialist", from_agent_id: "finance-specialist", to_agent_id: null, content: "Rent posted.", seq: 7, at, ...over };
}

test("an agent's message to Ankur is a notification, id and preview included", () => {
  assert.deepEqual(notificationOf(message({})), { type: "notification", id: "finance-specialist:7", agent_id: "finance-specialist", seq: 7, text: "Rent posted.", at });
});

test("nothing else notifies: his own message, an agent-to-agent message, a hath report, a reminder firing, other events", () => {
  assert.equal(notificationOf(message({ from_agent_id: null })), null);
  assert.equal(notificationOf(message({ to_agent_id: "other-agent" })), null);
  assert.equal(notificationOf(message({ kind: "helper_result", to_agent_id: "finance-specialist" })), null);
  assert.equal(notificationOf(message({ kind: "reminder", to_agent_id: "finance-specialist" })), null);
  assert.equal(notificationOf({ type: "work_changed", agent_id: "finance-specialist", at }), null);
  assert.equal(notificationOf(message({ content: " ```\n``` " })), null);
});

test("the preview is plain text: marks dropped, links and code reduced, whitespace collapsed", () => {
  assert.equal(previewOf("## Summary\n\n- **Rent** is [paid](https://x.test/a)\n- `tax` is *due*"), "Summary Rent is paid tax is due");
  assert.equal(previewOf("```ts\nconst a = 1;\n```"), "const a = 1;");
});

test("a long preview is cut with an ellipsis at the limit", () => {
  const text = previewOf("word ".repeat(200));
  assert.equal(text.length <= PREVIEW_MAX, true);
  assert.equal(text.endsWith("…"), true);
});

test("startNotifications emits one notification event for a message that is one, none for one that is not", () => {
  const bus = new EventBus(silentLog);
  const stop = startNotifications(bus);
  const seen: string[] = [];
  bus.subscribe((e) => seen.push(e.type));
  bus.emit(message({}));
  bus.emit(message({ from_agent_id: null }));
  assert.deepEqual(seen.filter((type) => type === "notification"), ["notification"]);
  assert.equal(seen.filter((type) => type === "message").length, 2);
  stop();
});
