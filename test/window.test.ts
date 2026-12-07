import assert from "node:assert/strict";
import { test } from "node:test";
import type { DwarMessage, DwarToolResultBlock } from "../src/types/domain.js";
import { ContextWindow, messageText, nowLine, RECEIPT_PREFIX, SETTLED_RESULT_MAX_CHARS, TRIMMED_TURN, type WindowLimits } from "../src/runtime/window.js";

const limits: WindowLimits = { limitTokens: 20_000, marginTokens: 1_000, trimTokens: 3_000, filesDir: "/files" };
const ceiling = limits.limitTokens - limits.marginTokens;
const fixed = { system: [{ type: "text" as const, text: "s".repeat(2_300) }], tools: [] };
const now = new Date("2026-12-01T12:00:00Z");
const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);

/** The window's weight as it would send it, read through its private total. */
const total = (window: ContextWindow) => (window as unknown as { total(): number }).total();

let ids = 0;
function step(window: ContextWindow, resultChars: number, opts: { thinking?: string; name?: string; input?: unknown } = {}): string {
  ids += 1;
  const id = `call-${ids}`;
  const turn: DwarMessage = {
    role: "assistant",
    content: [
      ...(opts.thinking === undefined ? [] : [{ type: "thinking" as const, thinking: opts.thinking, signature: "sig" }]),
      { type: "tool_use" as const, id, name: opts.name ?? "web_fetch", input: opts.input ?? { url: `https://example.com/${ids}` } },
    ],
  };
  const result: DwarToolResultBlock = { type: "tool_result", tool_use_id: id, content: `r${ids} ${"x".repeat(resultChars)}`, is_error: false };
  window.pushStep(turn, { results: [result] }, 50);
  return id;
}

function fresh(): ContextWindow {
  const window = new ContextWindow(limits);
  window.loaded = true;
  return window;
}

/** Every tool_use in `view` is answered by the very next turn, and every tool_result answers the turn before it. */
function pairsWhole(view: DwarMessage[]): void {
  view.forEach((message, index) => {
    const blocks = typeof message.content === "string" ? [] : message.content;
    for (const block of blocks) {
      if (block.type === "tool_use") {
        const next = view[index + 1];
        assert.ok(next && typeof next.content !== "string" && next.content.some((b) => b.type === "tool_result" && b.tool_use_id === block.id), `${block.id} keeps its result`);
      }
      if (block.type === "tool_result") {
        const prev = view[index - 1];
        assert.ok(prev && typeof prev.content !== "string" && prev.content.some((b) => b.type === "tool_use" && b.id === block.tool_use_id), `${block.tool_use_id} keeps its call`);
      }
    }
  });
}

test("fit never sends more than limit - margin, over transcripts of every mix, and never splits a call from its result", () => {
  let seed = 7;
  const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
  for (let trial = 0; trial < 40; trial += 1) {
    const window = fresh();
    for (let i = 0; i < 80; i += 1) {
      if (random() < 0.4) {
        window.pushMessages([`[From: Ankur · now]\n${"m".repeat(Math.floor(random() * 3_000))}`], i);
      } else {
        step(window, Math.floor(random() * 9_000), random() < 0.5 ? { thinking: "t".repeat(Math.floor(random() * 2_000)) } : {});
      }
      if (random() < 0.1) {
        window.settle();
      }
      const view = window.fit(fixed, later(i));
      assert.ok(total(window) <= ceiling, `trial ${trial} step ${i}: ${total(window)} over ${ceiling}`);
      pairsWhole(view);
      assert.equal(view[0]!.role, "user", "the view opens on a user turn");
    }
  }
});

test("a warm trim drops down to limit - margin - trim in one jump; a cold one only as far as it must", () => {
  for (const [gap, cold] of [[1, false], [60, true]] as const) {
    const window = fresh();
    window.fit(fixed, now);
    while (total(window) <= ceiling) {
      window.pushMessages(["m".repeat(2_300)], 0);
    }
    window.fit(fixed, later(gap));
    const after = total(window);
    if (cold) {
      assert.ok(after > ceiling - limits.trimTokens && after <= ceiling, `cold: ${after}`);
    } else {
      assert.ok(after <= ceiling - limits.trimTokens, `warm: ${after}`);
    }
  }
});

test("a trimmed view opens with the trimmed note, which lists the unsettled steps that left it", () => {
  const window = fresh();
  step(window, 18_000, { name: "steer_browser", input: { message: "open D2L and read HW3 due date" } });
  for (let i = 0; i < 6; i += 1) {
    step(window, 9_000);
  }
  const view = window.fit(fixed, now);
  const note = view[0]!.content as string;
  assert.ok(note.startsWith(TRIMMED_TURN));
  assert.match(note, /never redo one/);
  assert.match(note, /steer_browser .*read HW3 due date/);
});

test("a single result too large for the prompt shows as its receipt, and the call stays", () => {
  const window = fresh();
  window.pushMessages(["[From: Ankur · now]\nread the whole site"], 1);
  const id = step(window, 80_000);
  const view = window.fit(fixed, now);
  assert.ok(total(window) <= ceiling);
  const results = view.at(-1)!.content as DwarToolResultBlock[];
  assert.ok(String(results[0]!.content).startsWith(RECEIPT_PREFIX));
  assert.match(String(results[0]!.content), new RegExp(`/files/results/${id}\\.txt`));
  pairsWhole(view);
});

test("the cache mark sits on the last entry before the first unsettled step, or on the newest entry when all are settled", () => {
  const window = fresh();
  window.pushMessages(["one", "two"], 2);
  let view = window.fit(fixed, now);
  assert.deepEqual(view.map((m) => m.cache_breakpoint === true), [false, true]);
  step(window, 10);
  step(window, 10);
  view = window.fit(fixed, now);
  assert.deepEqual(view.map((m) => m.cache_breakpoint === true), [false, true, false, false, false, false]);
});

test("settle drops thinking, text-only steps and large results, and leaves the agent yielded", () => {
  const window = fresh();
  step(window, 10, { thinking: "private" });
  step(window, SETTLED_RESULT_MAX_CHARS + 10);
  window.pushStep({ role: "assistant", content: [{ type: "text", text: "said to no one" }] }, { note: "[continue] …" }, 5);
  window.settle();
  assert.equal(window.unchangedSinceYield(), true);
  const sent = JSON.stringify(window.fit(fixed, now));
  assert.ok(!sent.includes("private"));
  assert.ok(!sent.includes("said to no one"));
  assert.ok(sent.includes(RECEIPT_PREFIX));
});

test("measure makes the provider's count the prompt's weight, shared among the parts new in the call", () => {
  const window = fresh();
  window.pushMessages(["a".repeat(2_300), "b".repeat(4_600)], 2);
  window.fit(fixed, now);
  window.measure({ input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 900 });
  assert.equal(Math.round(total(window)), 3_000);
  window.pushMessages(["c".repeat(230)], 3);
  window.fit(fixed, now);
  window.measure({ input_tokens: 150, output_tokens: 1, cache_read_input_tokens: 3_000, cache_creation_input_tokens: 0 });
  assert.equal(Math.round(total(window)), 3_150, "the new message alone takes the difference");
  window.fit(fixed, now);
  window.measure({ input_tokens: 0, output_tokens: 1, cache_read_input_tokens: 3_100, cache_creation_input_tokens: 0 });
  assert.equal(Math.round(total(window)), 3_100, "with nothing new, the system and tools absorb it");
});

test("each inbound message is labelled with who wrote it, or the reminder or notice it is, and when", () => {
  const createdAt = new Date("2026-12-01T17:00:00Z");
  assert.match(messageText({ fromAgentId: null, kind: "message", reminderTitle: null, createdAt, content: "hi" }), /^\[From: Ankur · 2026-12-01T[^\]]+\]\nhi$/);
  assert.match(messageText({ fromAgentId: "me", kind: "reminder", reminderTitle: "Email triage", createdAt, content: "triage" }), /^\[Reminder "Email triage" · [^\]]+\]\ntriage$/);
  assert.match(messageText({ fromAgentId: "me", kind: "notice", reminderTitle: null, createdAt, content: "x" }), /^\[Notice from hath · /);
});

test("the Now line closes a step's tool results with the clock, and never touches the cached prefix", () => {
  process.env.TZ = "America/Detroit";
  const at = new Date("2026-12-02T04:53:47Z");
  assert.equal(nowLine(at), "[Now: Tue Dec 1 2026, 11:53:47 PM EST]");
  const window = fresh();
  window.pushMessages(["[From: Ankur · 2026-12-01T23:50:00-05:00]\nsubmit it"], 1);
  assert.doesNotMatch(JSON.stringify(window.fit(fixed, now)), /\[Now:/, "no stamp before the work's first step");
  step(window, 10);
  const view = window.fit(fixed, at);
  const last = view[view.length - 1]!;
  assert.ok(typeof last.content !== "string" && last.content.some((block) => block.type === "text" && block.text === nowLine(at)));
  assert.doesNotMatch(JSON.stringify(view.slice(0, -1)), /\[Now:/);
});
