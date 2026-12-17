import assert from "node:assert/strict";
import { test } from "node:test";
import type { DwarMessage, DwarToolResultBlock } from "../src/types/domain.js";
import { CAPPED_TURN, CONTINUE_TURN, ContextWindow, messageText, nowLine, RECEIPT_PREFIX, SETTLED_RESULT_MAX_CHARS, TRIMMED_TURN, type WindowLimits } from "../src/runtime/window.js";

/** read_file keeps 100 characters once settled; every other tool the default. */
const limits: WindowLimits = {
  limitTokens: 20_000,
  marginTokens: 1_000,
  trimTokens: 3_000,
  filesDir: "/files",
  settledResultChars: (name) => (name === "read_file" ? 100 : SETTLED_RESULT_MAX_CHARS),
};
const ceiling = limits.limitTokens - limits.marginTokens;
const fixed = { system: [{ type: "text" as const, text: "s".repeat(2_300) }], tools: [], directory: "" };
const usage = (read: number, written: number) => ({ input_tokens: 0, output_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: written, ephemeral_5m_input_tokens: written, ephemeral_1h_input_tokens: 0 });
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


/** JSON of each message, to compare views byte for byte. */
const bytes = (messages: DwarMessage[]) => messages.map((message) => JSON.stringify(message));

/** True when `earlier` is a prefix of `later`: nothing the earlier call sent changed. */
function grewOnly(earlier: DwarMessage[], later: DwarMessage[]): boolean {
  return bytes(earlier).every((message, index) => bytes(later)[index] === message);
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
      const { messages, report } = window.fit(fixed, later(random() < 0.1 ? i + 10 : i * 0.1));
      assert.ok(total(window) <= ceiling, `trial ${trial} step ${i}: ${total(window)} over ${ceiling}`);
      assert.equal(report.over, 0);
      pairsWhole(messages);
      assert.equal(messages[0]!.role, "user", "the view opens on a user turn");
    }
  }
});

test("every rewrite, a warm jump or a cold call, lands at limit - margin - trim", () => {
  for (const gap of [1, 60]) {
    const window = fresh();
    window.fit(fixed, now);
    while (total(window) <= ceiling) {
      window.pushMessages(["m".repeat(2_300)], 0);
    }
    const { report } = window.fit(fixed, later(gap));
    assert.ok(total(window) <= ceiling - limits.trimTokens, `gap ${gap}: ${total(window)}`);
    assert.equal(report.cold, gap >= 5);
  }
});

test("a trimmed view opens with the trimmed note, which lists the steps that left it", () => {
  const window = fresh();
  step(window, 18_000, { name: "steer_browser", input: { message: "open D2L and read HW3 due date" } });
  for (let i = 0; i < 6; i += 1) {
    step(window, 9_000);
  }
  const note = window.fit(fixed, now).messages[0]!.content as string;
  assert.ok(note.startsWith(TRIMMED_TURN));
  assert.match(note, /never redo one/);
  assert.match(note, /steer_browser .*read HW3 due date/);
});

test("a single result too large for the prompt shows as its receipt, and the call stays", () => {
  const window = fresh();
  window.pushMessages(["[From: Ankur · now]\nread the whole site"], 1);
  const id = step(window, 80_000);
  const { messages } = window.fit(fixed, now);
  assert.ok(total(window) <= ceiling);
  const results = messages.at(-1)!.content as DwarToolResultBlock[];
  assert.ok(String(results[0]!.content).startsWith(RECEIPT_PREFIX));
  assert.match(String(results[0]!.content), new RegExp(`/files/results/${id}\\.txt`));
  pairsWhole(messages);
});

test("between rewrites the prompt only grows: steps keep their thinking and Now line, and a settled work changes no byte", () => {
  const window = fresh();
  window.pushMessages(["[From: Ankur · now]\ncheck the syllabus"], 1);
  const calls = [window.fit(fixed, now)];
  step(window, 100, { thinking: "first look" });
  calls.push(window.fit(fixed, later(0.1)));
  window.pushStep({ role: "assistant", content: [{ type: "thinking", thinking: "nothing to call", signature: "sig" }, { type: "text", text: "thinking aloud" }] }, { note: CONTINUE_TURN }, 5);
  calls.push(window.fit(fixed, later(0.2)));
  step(window, 100, { thinking: "second look" });
  window.settle();
  window.pushMessages(["[From: Ankur · now]\nand the exam?"], 2);
  calls.push(window.fit(fixed, later(3)));
  for (let i = 1; i < calls.length; i += 1) {
    assert.ok(grewOnly(calls[i - 1]!.messages, calls[i]!.messages), `call ${i} rewrote what call ${i - 1} sent`);
    assert.deepEqual(calls[i]!.report.changed, []);
    assert.equal(calls[i]!.report.cold, false);
  }
  assert.match(JSON.stringify(calls.at(-1)!.messages), /first look[\s\S]*\[Now: [\s\S]*thinking aloud[\s\S]*second look/);
});

test("the next rewrite compacts settled steps: thinking, Now lines, text-only turns, and results longer than their tool keeps", () => {
  const window = fresh();
  window.pushMessages(["[From: Ankur · now]\nread it"], 1);
  window.fit(fixed, now);
  window.measure(usage(0, 1_000));
  step(window, 10, { thinking: "private" });
  window.fit(fixed, later(0.1));
  window.measure(usage(1_000, 100));
  step(window, 200, { name: "read_file", input: { path: "/home/notes.md" } });
  step(window, 200);
  window.pushStep({ role: "assistant", content: [{ type: "text", text: "said to no one" }] }, { note: CAPPED_TURN }, 5);
  window.settle();
  assert.equal(window.unchangedSinceYield(), true);
  window.pushMessages(["[From: Ankur · now]\nthanks"], 2);
  const { messages, report } = window.fit(fixed, later(30));
  const sent = JSON.stringify(messages);
  assert.ok(!sent.includes("private"));
  assert.ok(!sent.includes("said to no one"));
  assert.ok(!sent.includes("[Now:"));
  assert.match(sent, /\[too large\] read_file \{\\"path\\":\\"\/home\/notes\.md\\"\} · \d+ chars/, "read_file keeps 100 characters");
  assert.equal((sent.match(/\[too large\]/g) ?? []).length, 1, "web_fetch keeps the default");
  assert.deepEqual(report, { ...report, cold: true, changed: ["compacted"] });
});

test("a directory change waits for the next rewrite; a change to the agent's own system part goes out at once", () => {
  const system = (directory: string, charter: string) => ({
    system: [{ type: "text" as const, text: `doctrine\n\n${directory}`, cache: true }, { type: "text" as const, text: charter, cache: true }],
    tools: [],
    directory,
  });
  const window = fresh();
  window.pushMessages(["[From: Ankur · now]\nhi"], 1);
  window.fit(system("- a", "charter"), now);
  step(window, 10);
  const warm = window.fit(system("- a\n- b", "charter"), later(1));
  assert.match(JSON.stringify(warm.system), /- a"/, "the old directory stays while warm");
  assert.deepEqual(warm.report.changed, []);
  const own = window.fit(system("- a\n- b", "new charter"), later(2));
  assert.match(JSON.stringify(own.system), /- a\\n- b[\s\S]*new charter/);
  assert.deepEqual(own.report.changed, ["fixed"]);
  const cold = window.fit(system("- a\n- b\n- c", "new charter"), later(20));
  assert.match(JSON.stringify(cold.system), /- c/, "a cold call is a rewrite and takes the newest directory");
});

test("fit never refuses: a message alone over the limit is cut to fit, and a prompt nothing can shrink is sent and reported", () => {
  const window = fresh();
  window.pushMessages([`[From: Ankur · now]\n${"p".repeat(200_000)}`], 1);
  const { messages, report } = window.fit(fixed, now);
  assert.ok(total(window) <= ceiling);
  assert.match(messages.at(-1)!.content as string, /^\[From: Ankur · now\]\np+\n\[cut\] .*get_messages/);
  assert.equal(report.over, 0);
  const huge = { system: [{ type: "text" as const, text: "s".repeat(60_000) }], tools: [], directory: "" };
  const over = fresh();
  over.pushMessages(["[From: Ankur · now]\nhi"], 1);
  const sent = over.fit(huge, now);
  assert.ok(sent.report.over > 0, "the over is reported");
  assert.equal(sent.messages.length, 1);
});

test("a cold window with older entries in the log and no work in progress asks to be reloaded", () => {
  const window = new ContextWindow(limits);
  assert.equal(window.needsLoad(now), true, "never loaded");
  window.load({ messages: [{ at: now, text: "[From: Ankur · now]\nold" }], steps: [] }, true, 1);
  window.pushMessages(["[From: Ankur · now]\nnew"], 2);
  window.fit(fixed, now);
  assert.equal(window.needsLoad(later(1)), false, "warm");
  step(window, 10);
  assert.equal(window.needsLoad(later(30)), false, "work in progress");
  window.settle();
  assert.equal(window.needsLoad(later(30)), true);
  window.load({ messages: [], steps: [] }, true, 2);
  assert.deepEqual(window.fit(fixed, later(30)).report.changed, ["reloaded"]);
});

test("measure makes the provider's count the prompt's weight, shared among the parts new in the call", () => {
  const window = fresh();
  window.pushMessages(["a".repeat(2_300), "b".repeat(4_600)], 2);
  window.fit(fixed, now);
  window.measure({ ...usage(2_000, 900), input_tokens: 100 });
  assert.equal(Math.round(total(window)), 3_000);
  window.pushMessages(["c".repeat(230)], 3);
  window.fit(fixed, now);
  window.measure({ ...usage(3_000, 0), input_tokens: 150 });
  assert.equal(Math.round(total(window)), 3_150, "the new message alone takes the difference");
  window.fit(fixed, now);
  window.measure(usage(3_100, 0));
  assert.equal(Math.round(total(window)), 3_100, "with nothing new, the system and tools absorb it");
});

test("each inbound message is labelled with who wrote it, or the reminder or hath report it is, and when", () => {
  const createdAt = new Date("2026-12-01T17:00:00Z");
  assert.match(messageText({ fromAgentId: null, kind: "message", reminderTitle: null, createdAt, content: "hi" }), /^\[From: Ankur · 2026-12-01T[^\]]+\]\nhi$/);
  assert.match(messageText({ fromAgentId: "me", kind: "reminder", reminderTitle: "Email triage", createdAt, content: "triage" }), /^\[Reminder "Email triage" · [^\]]+\]\ntriage$/);
  const report = (kind: "helper_result" | "tool_result" | "watch" | "failure") => messageText({ fromAgentId: "me", kind, reminderTitle: null, createdAt, content: "x" });
  assert.match(report("helper_result"), /^\[Helper · [^\]]+\]\nx$/);
  assert.match(report("tool_result"), /^\[Tool result · /);
  assert.match(report("watch"), /^\[Watch · /);
  assert.match(report("failure"), /^\[Failure · /);
});

test("the Now line closes a step's tool results with the clock of the call it was newest in, and stays on that step", () => {
  process.env.TZ = "America/Detroit";
  const at = new Date("2026-12-02T04:53:47Z");
  assert.equal(nowLine(at), "[Now: Tue Dec 1 2026, 11:53:47 PM EST]");
  const window = fresh();
  window.pushMessages(["[From: Ankur · 2026-12-01T23:50:00-05:00]\nsubmit it"], 1);
  assert.doesNotMatch(JSON.stringify(window.fit(fixed, at).messages), /\[Now:/, "no stamp before the work's first step");
  step(window, 10);
  const first = window.fit(fixed, at).messages;
  const last = first[first.length - 1]!;
  assert.ok(typeof last.content !== "string" && last.content.some((block) => block.type === "text" && block.text === nowLine(at)));
  step(window, 10);
  const next = window.fit(fixed, new Date(at.getTime() + 60_000)).messages;
  assert.ok(grewOnly(first, next));
  assert.equal((JSON.stringify(next).match(/\[Now:/g) ?? []).length, 2);
});

/** A step of `n` parallel tool calls: one assistant turn, one results message. */
function wideStep(window: ContextWindow, n: number): void {
  const calls = Array.from({ length: n }, (_, i) => ({ type: "tool_use" as const, id: `wide-${++ids}-${i}`, name: "web_fetch", input: { url: `https://example.com/${i}` } }));
  const results: DwarToolResultBlock[] = calls.map((call) => ({ type: "tool_result", tool_use_id: call.id, content: "ok", is_error: false }));
  window.pushStep({ role: "assistant", content: calls }, { results }, 50);
}

test("a call that adds more blocks than the provider looks back marks the previous call's last message, and the report says so", () => {
  const window = fresh();
  window.pushMessages(["[From: Ankur · t]\ngo"], 1);
  step(window, 10);
  const first = window.fit(fixed, now);
  assert.equal(first.report.lookbackMarked, false);
  window.measure(usage(0, 500));
  const cached = first.messages.length;
  wideStep(window, 9);
  const second = window.fit(fixed, later(1));
  assert.equal(second.report.lookbackMarked, true);
  assert.deepEqual(second.report.changed, []);
  const marked = second.messages.map((message, index) => (message.cache_breakpoint === true ? index : -1)).filter((index) => index >= 0);
  assert.deepEqual(marked, [cached - 1], "one mark, on the last message the previous call sent");
  assert.ok(grewOnly(first.messages.slice(0, cached - 1), second.messages), "nothing else of what was sent changed");
  window.measure(usage(500, 900));
  step(window, 10);
  const third = window.fit(fixed, later(2));
  assert.equal(third.report.lookbackMarked, false, "a small step needs no mark");
  assert.ok(third.messages.every((message) => message.cache_breakpoint === undefined));
});

test("a burst of arrivals marks the previous call's last message too; a cold or rewritten prompt does not", () => {
  const window = fresh();
  step(window, 10);
  const first = window.fit(fixed, now);
  window.measure(usage(0, 500));
  window.pushMessages(Array.from({ length: 20 }, (_, i) => `[From: Ankur · t]\nm${i}`), 20);
  const burst = window.fit(fixed, later(1));
  assert.equal(burst.report.lookbackMarked, true);
  assert.equal(burst.messages[first.messages.length - 1]!.cache_breakpoint, true);
  window.measure(usage(500, 900));
  window.pushMessages(Array.from({ length: 20 }, (_, i) => `[From: Ankur · t]\nn${i}`), 40);
  assert.equal(window.fit(fixed, later(10)).report.lookbackMarked, false, "a cold cache has no entry to reach");
});

test("images pile up between rewrites and a rewrite leaves the newest three", () => {
  const window = fresh();
  const shot = (): void => {
    ids += 1;
    const id = `shot-${ids}`;
    window.pushStep(
      { role: "assistant", content: [{ type: "tool_use", id, name: "screenshot", input: { path: `/s/${ids}.png` } }] },
      { results: [{ type: "tool_result", tool_use_id: id, content: [{ type: "image", media_type: "image/png", data: "AAAA" }], is_error: false }] },
      50,
    );
  };
  window.pushMessages(["[From: Ankur · t]\nlook"], 1);
  shot();
  let previous = window.fit(fixed, now);
  window.measure(usage(0, 1_000));
  for (let i = 0; i < 4; i += 1) {
    shot();
    const next = window.fit(fixed, later(i + 1));
    assert.deepEqual(next.report.changed, [], "an image never clears in place mid-work");
    assert.ok(grewOnly(previous.messages, next.messages));
    window.measure(usage(1_000, 500));
    previous = next;
  }
  assert.equal((JSON.stringify(previous.messages).match(/"type":"image"/g) ?? []).length, 5);
  const rewritten = window.fit(fixed, later(30));
  assert.equal((JSON.stringify(rewritten.messages).match(/"type":"image"/g) ?? []).length, 3);
  assert.equal((JSON.stringify(rewritten.messages).match(/cleared from view/g) ?? []).length, 2);
});

test("a call that never completed leaves the cache state as the last completed call set it", () => {
  const window = fresh();
  step(window, 10);
  window.fit(fixed, now);
  window.measure(usage(0, 500));
  step(window, 10);
  window.fit(fixed, later(1));
  // that call failed: no measure. Five and a half minutes after the completed one its entry has expired, so a mark would write that prefix again.
  wideStep(window, 20);
  const retry = window.fit(fixed, later(5.5));
  assert.equal(retry.report.cold, false);
  assert.equal(retry.report.lookbackMarked, false);
  window.measure(usage(500, 900));
  wideStep(window, 20);
  assert.equal(window.fit(fixed, later(6.5)).report.lookbackMarked, true, "a completed call is marked again");
});

test("images past the request byte bound clear as at a rewrite, without a cold cache", () => {
  const window = fresh();
  const shot = (chars: number): void => {
    ids += 1;
    const id = `big-${ids}`;
    window.pushStep(
      { role: "assistant", content: [{ type: "tool_use", id, name: "screenshot", input: { path: `/s/${ids}.png` } }] },
      { results: [{ type: "tool_result", tool_use_id: id, content: [{ type: "image", media_type: "image/png", data: "A".repeat(chars) }], is_error: false }] },
      50,
    );
  };
  window.pushMessages(["[From: Ankur · t]\nlook"], 1);
  for (let i = 0; i < 6; i += 1) {
    shot(4_000_000);
  }
  window.fit(fixed, now);
  window.measure(usage(0, 1_000));
  const bounded = window.fit(fixed, later(1));
  assert.equal(bounded.report.cold, false);
  assert.equal((JSON.stringify(bounded.messages).match(/"type":"image"/g) ?? []).length, 3);
});
