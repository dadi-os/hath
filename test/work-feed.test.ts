import assert from "node:assert/strict";
import { test } from "node:test";
import { EventBus, type RuntimeEvent } from "../src/runtime/events.js";
import { WorkFeed } from "../src/runtime/work-feed.js";
import { silentLog } from "./helpers.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("work_changed is coalesced to one per agent per interval, and idle sends one at once", async () => {
  const bus = new EventBus(silentLog);
  const seen: RuntimeEvent[] = [];
  bus.subscribe((event) => seen.push(event));
  const feed = new WorkFeed(bus, 30);
  feed.touch("a");
  feed.touch("a");
  feed.touch("b");
  assert.equal(seen.length, 0);
  await wait(60);
  assert.deepEqual(seen.map((event) => event.type === "work_changed" && event.agent_id).sort(), ["a", "b"]);
  feed.touch("a");
  feed.idle("a");
  assert.equal(seen.length, 3);
  await wait(60);
  assert.equal(seen.length, 3, "the pending touch was dropped by idle");
});
