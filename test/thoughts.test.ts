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

test("thoughts go out leading and trailing at most once per interval, numbered by the agent's model calls", async () => {
  const { thoughts, sent } = feed(40);
  const first = thoughts.stepStarted("a");
  thoughts.thinking(first, "Reading ");
  await tick(5);
  thoughts.thinking(first, "the page ");
  thoughts.thinking(first, "first.");
  assert.deepEqual(sent.map((event) => event.text), ["Reading"]);
  await tick(60);
  assert.deepEqual(sent.map((event) => [event.agent_id, event.step, event.seq, event.text, event.thinking]), [
    ["a", 1, 1, "Reading", "Reading "],
    ["a", 1, 2, "Reading the page first.", "Reading the page first."],
  ]);

  thoughts.stepEnded(first);
  const second = thoughts.stepStarted("a");
  thoughts.thinking(second, "Next.");
  await tick(60);
  assert.deepEqual([sent.at(-1)?.step, sent.at(-1)?.seq, sent.at(-1)?.text], [2, 1, "Next."], "a new step counts seq from 1 again");

  const third = thoughts.stepStarted("a");
  assert.equal(third.step, 3, "steps never repeat for an agent, whatever work they belong to");
  assert.equal(thoughts.stepStarted("b").step, 1, "each agent counts its own");
});

test("a finished step sends no late thought, a cancelled call cannot end the next one, and a retry starts the text again", async () => {
  const { thoughts, sent } = feed(40);
  const first = thoughts.stepStarted("a");
  thoughts.thinking(first, "one");
  await tick(5);
  thoughts.thinking(first, " two");
  thoughts.stepEnded(first);
  await tick(60);
  assert.deepEqual(sent.map((event) => event.text), ["one"]);

  const cancelled = thoughts.stepStarted("a");
  const next = thoughts.stepStarted("a");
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

test("an agent's step in flight is its whole thinking so far, and nothing once the step ends", () => {
  const { thoughts } = feed(40);
  assert.equal(thoughts.current("a"), null);
  const step = thoughts.stepStarted("a");
  thoughts.thinking(step, "Weighing ");
  thoughts.thinking(step, "the two dates.");
  const held = thoughts.current("a");
  assert.deepEqual([held?.step, held?.thinking], [1, "Weighing the two dates."]);
  assert.ok(Date.parse(held!.started_at) <= Date.now());
  assert.equal(thoughts.current("b"), null);
  thoughts.stepEnded(step);
  assert.equal(thoughts.current("a"), null, "the buffer goes with the step");
});
