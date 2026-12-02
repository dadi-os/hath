import assert from "node:assert/strict";
import { test } from "node:test";
import { EventBus, type RuntimeEvent } from "../src/runtime/events.js";
import { newestBytes, THINKING_MAX_BYTES, THOUGHT_CHARS, THOUGHT_INTERVAL_MS, ThoughtFeed, thoughtTail } from "../src/runtime/presence-feed.js";
import { silentLog } from "./helpers.js";

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function feed(intervalMs: number) {
  const bus = new EventBus(silentLog);
  const sent: Extract<RuntimeEvent, { type: "agent_thought" }>[] = [];
  bus.subscribe((event) => {
    if (event.type === "agent_thought") {
      sent.push(event);
    }
  });
  return { thoughts: new ThoughtFeed(bus, intervalMs), sent };
}

test("a thought is the tail of the step's thinking on one line, cut at a word with a leading ellipsis", () => {
  assert.equal(thoughtTail(""), null);
  assert.equal(thoughtTail("  \n "), null);
  assert.equal(thoughtTail("**Checking the syllabus**\n\nThe exam is"), "**Checking the syllabus** The exam is");
  const long = `${"start ".repeat(60)}then the ending words`;
  const tail = thoughtTail(long) ?? "";
  assert.ok(tail.startsWith("…"));
  assert.ok(tail.length <= THOUGHT_CHARS);
  assert.ok(tail.endsWith("then the ending words"));
  assert.match(tail, /^…start start /, "the cut falls on a word boundary");
});

test("thoughts go out leading and trailing at most once per interval, numbered by the wake's model calls", async () => {
  const { thoughts, sent } = feed(40);
  const first = thoughts.stepStarted("a", "wake-1");
  thoughts.thinking(first, "Reading ");
  await tick(5);
  thoughts.thinking(first, "the page ");
  thoughts.thinking(first, "first.");
  assert.deepEqual(sent.map((event) => event.text), ["Reading"]);
  await tick(60);
  assert.deepEqual(sent.map((event) => [event.agent_id, event.wake_id, event.step, event.seq, event.text, event.thinking]), [
    ["a", "wake-1", 1, 1, "Reading", "Reading "],
    ["a", "wake-1", 1, 2, "Reading the page first.", "Reading the page first."],
  ]);

  thoughts.stepEnded(first);
  const second = thoughts.stepStarted("a", "wake-1");
  thoughts.thinking(second, "Next.");
  await tick(60);
  assert.deepEqual([sent.at(-1)?.step, sent.at(-1)?.seq, sent.at(-1)?.text], [2, 1, "Next."], "a new step counts seq from 1 again");

  thoughts.wakeEnded("wake-1");
  const fresh = thoughts.stepStarted("a", "wake-2");
  assert.equal(fresh.step, 1);
});

test("a finished step sends no late thought, a cancelled call cannot end the next one, and a retry starts the text again", async () => {
  const { thoughts, sent } = feed(40);
  const first = thoughts.stepStarted("a", "w");
  thoughts.thinking(first, "one");
  await tick(5);
  thoughts.thinking(first, " two");
  thoughts.stepEnded(first);
  await tick(60);
  assert.deepEqual(sent.map((event) => event.text), ["one"]);

  const cancelled = thoughts.stepStarted("a", "w");
  const next = thoughts.stepStarted("a", "w");
  thoughts.stepEnded(cancelled);
  thoughts.thinking(cancelled, "stale");
  thoughts.thinking(next, "fresh");
  await tick(60);
  assert.deepEqual(sent.map((event) => event.text), ["one", "fresh"]);

  thoughts.retried(next);
  thoughts.thinking(next, "retried");
  await tick(60);
  assert.deepEqual([sent.at(-1)?.thinking, sent.at(-1)?.seq, sent.at(-1)?.reset], ["retried", 1, true], "a retry starts the step over and says so once");
  thoughts.thinking(next, " again");
  await tick(60);
  assert.deepEqual([sent.at(-1)?.thinking, sent.at(-1)?.seq, sent.at(-1)?.reset], ["retried again", 2, undefined]);
});

test("thoughts go out at most every 250 ms, and carry the step's newest 32 KB of thinking", () => {
  assert.equal(THOUGHT_INTERVAL_MS, 250);
  const long = "é".repeat(THINKING_MAX_BYTES);
  const kept = newestBytes(`${long}end`, THINKING_MAX_BYTES);
  assert.ok(Buffer.byteLength(kept) <= THINKING_MAX_BYTES);
  assert.ok(kept.endsWith("éend"), "the newest text is kept, cut at a character");
  assert.equal(newestBytes("short", THINKING_MAX_BYTES), "short");
});

test("a wake's step in flight is its whole thinking so far, and nothing once the step ends", () => {
  const { thoughts } = feed(40);
  assert.equal(thoughts.inFlight("a", "w"), null);
  const step = thoughts.stepStarted("a", "w");
  thoughts.thinking(step, "Weighing ");
  thoughts.thinking(step, "the two dates.");
  const held = thoughts.inFlight("a", "w");
  assert.deepEqual([held?.step, held?.thinking], [1, "Weighing the two dates."]);
  assert.ok(Date.parse(held!.started_at) <= Date.now());
  assert.equal(thoughts.inFlight("a", "other-wake"), null);
  thoughts.stepEnded(step);
  assert.equal(thoughts.inFlight("a", "w"), null, "the buffer goes with the step");
});
