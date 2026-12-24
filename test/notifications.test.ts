import assert from "node:assert/strict";
import { test } from "node:test";
import { EventBus, type RuntimeEvent } from "../src/runtime/events.js";
import { notificationOf, previewOf, startNotifications, PREVIEW_MAX } from "../src/runtime/notifications.js";
import { createPlanAlerts } from "../src/runtime/plan-alerts.js";
import type { PlanItem } from "../src/yaad/client.js";
import { mockYaad, silentLog } from "./helpers.js";

const at = "2026-12-07T12:00:00.000Z";

function message(over: Partial<Extract<RuntimeEvent, { type: "message" }>>): RuntimeEvent {
  return { type: "message", agent_id: "finance-specialist", from_agent_id: "finance-specialist", to_agent_id: null, content: "Rent posted.", seq: 7, at, ...over };
}

test("an agent's message to Ankur is a notification, id and preview included", () => {
  assert.deepEqual(notificationOf(message({})), { type: "notification", kind: "message", id: "finance-specialist:7", agent_id: "finance-specialist", seq: 7, text: "Rent posted.", at });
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
  const { stop } = startNotifications(bus);
  const seen: string[] = [];
  bus.subscribe((e) => seen.push(e.type));
  bus.emit(message({}));
  bus.emit(message({ from_agent_id: null }));
  assert.deepEqual(seen.filter((type) => type === "notification"), ["notification"]);
  assert.equal(seen.filter((type) => type === "message").length, 2);
  stop();
});

test("a failed agent, a failed route and a coming plan are notifications, readable back by id", () => {
  const bus = new EventBus(silentLog);
  const notifications = startNotifications(bus);
  const seen: RuntimeEvent[] = [];
  bus.subscribe((e) => (e.type === "notification" ? seen.push(e) : undefined));
  bus.emit({ type: "agent_failed", agent_id: "finance-specialist", at });
  bus.emit({ type: "router_failed", message: "**Dwar** is down", at });
  bus.emit({ type: "plan_soon", plan_id: "p1", title: "Office hours", place: "Room 101", starts_at: "2026-12-07T12:09:30.000Z", at });
  assert.deepEqual(
    seen.map((e) => (e.type === "notification" ? [e.kind, e.text] : null)),
    [
      ["agent_error", "Stopped on an error. Its thread shows where."],
      ["route_failed", "Dwar is down"],
      ["plan_soon", "Starts in 10 min · Room 101"],
    ],
  );
  assert.equal(notifications.find("plan:p1:1796645370")?.kind, "plan_soon");
  bus.emit(message({}));
  assert.equal(notifications.find("finance-specialist:7"), null);
  notifications.stop();
});

test("a plan is announced once, ten minutes ahead; declined, all-day and multi-day plans never are", async () => {
  const bus = new EventBus(silentLog);
  const announced: string[] = [];
  bus.subscribe((e) => (e.type === "plan_soon" ? announced.push(e.plan_id) : undefined));
  const plan = (id: string, over: Partial<PlanItem> = {}): PlanItem => ({ id, title: id, start_at: "2026-12-07T12:08:00.000Z", end_at: "2026-12-07T13:00:00.000Z", all_day: false, rsvp: null, place: null, ...over });
  const yaad = mockYaad({
    plans: () => [
      plan("soon"),
      plan("declined", { rsvp: "no" }),
      plan("all-day", { all_day: true }),
      plan("trip", { end_at: "2026-12-10T12:00:00.000Z" }),
      plan("started", { start_at: "2026-12-07T11:59:00.000Z" }),
      plan("later", { start_at: "2026-12-07T12:30:00.000Z" }),
    ],
  });
  const check = createPlanAlerts({ yaad, events: bus, log: silentLog });
  await check(new Date(at));
  await check(new Date(Date.parse(at) + 90_000));
  assert.deepEqual(announced, ["soon"]);
});
