import assert from "node:assert/strict";
import { test } from "node:test";
import { EventBus, type RuntimeEvent } from "../src/runtime/events.js";
import { THOUGHT_CHARS, ThoughtFeed, thoughtHead } from "../src/runtime/presence-feed.js";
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

test("a thought is the head of the step's thinking on one line, cut at a word at the cap, with no ellipsis", () => {
  assert.equal(thoughtHead(""), null);
  assert.equal(thoughtHead("  \n "), null);
  assert.deepEqual(thoughtHead("**Checking the syllabus**\n\nThe exam is"), { text: "**Checking the syllabus** The exam is", capped: false });
  const long = `${"word ".repeat(55)}ending`;
  const head = thoughtHead(long);
  assert.equal(head?.capped, true);
  assert.ok((head?.text.length ?? 0) <= THOUGHT_CHARS);
  assert.ok(head?.text.startsWith("word word "));
  assert.match(head?.text ?? "", /word$/, "the cut falls on a word boundary, no ellipsis");
  assert.deepEqual(thoughtHead(`${long} and much more`), head, "more text past the cap leaves the head as it was");
  assert.deepEqual(thoughtHead("x".repeat(400)), { text: "x".repeat(THOUGHT_CHARS), capped: true });
});

test("a step's head grows until its cap, then the step sends nothing more; the next step starts a new head", async () => {
  const { thoughts, sent } = feed(10);
  const first = thoughts.stepStarted("a", "w");
  thoughts.thinking(first, "word ".repeat(30));
  await tick(25);
  thoughts.thinking(first, "word ".repeat(40));
  await tick(25);
  const capped = sent.at(-1)?.text ?? "";
  assert.ok(capped.length <= THOUGHT_CHARS && capped.length > 200);
  const count = sent.length;
  thoughts.thinking(first, "and a great deal more thinking ".repeat(5));
  await tick(25);
  thoughts.thinking(first, "still more");
  await tick(25);
  assert.equal(sent.length, count, "no event after the cap");
  assert.ok(sent.every((event, index) => index === 0 || event.text.startsWith(sent[0]!.text)), "the start never slides");

  thoughts.stepEnded(first);
  const second = thoughts.stepStarted("a", "w");
  thoughts.thinking(second, "A new step.");
  await tick(25);
  assert.deepEqual([sent.at(-1)?.step, sent.at(-1)?.text], [2, "A new step."]);
});

test("an unchanged head is not sent again", async () => {
  const { thoughts, sent } = feed(10);
  const step = thoughts.stepStarted("a", "w");
  thoughts.thinking(step, "Same");
  await tick(25);
  thoughts.thinking(step, "  \n");
  await tick(25);
  assert.deepEqual(sent.map((event) => event.text), ["Same"]);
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
  assert.deepEqual(sent.map((event) => [event.agent_id, event.wake_id, event.step, event.text]), [
    ["a", "wake-1", 1, "Reading"],
    ["a", "wake-1", 1, "Reading the page first."],
  ]);

  thoughts.stepEnded(first);
  const second = thoughts.stepStarted("a", "wake-1");
  thoughts.thinking(second, "Next.");
  await tick(60);
  assert.equal(sent.at(-1)?.step, 2);
  assert.equal(sent.at(-1)?.text, "Next.");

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
  assert.equal(sent.at(-1)?.text, "retried");
});
