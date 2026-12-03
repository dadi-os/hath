import assert from "node:assert/strict";
import { test } from "node:test";
import { compareKeys, decodeCursor, encodeCursor, eventKey, sweepBlocks, workId, type HistoryEvent } from "../src/timeline.js";

/** Seconds into the fixture, as epoch microseconds. */
const s = (seconds: number) => 1_800_000_000_000_000 + seconds * 1_000_000;
const usage = { input_tokens: 10, output_tokens: 2, cache_write: 1, cache_read: 100 };

const inbound = (seq: number, at: number): HistoryEvent => ({ kind: "mark", seq, at: s(at), inbound: true });
const outbound = (seq: number, at: number): HistoryEvent => ({ kind: "mark", seq, at: s(at), inbound: false });
const arrival = (seq: number, at: number): HistoryEvent => ({ kind: "arrival", id: `m-${seq}`, seq, at: s(at) });
const turn = (id: string, at: number, toolCalls = 1): HistoryEvent => ({ kind: "turn", id, at: s(at), usage, toolCalls });
const result = (at: number): HistoryEvent => ({ kind: "result", at: s(at) });
const failure = (id: string, at: number): HistoryEvent => ({ kind: "failure", id, at: s(at) });

const sweep = (events: HistoryEvent[], opts: { startSeq?: number | null; floor?: number | null; trailing?: boolean; working?: boolean; now?: number } = {}) =>
  sweepBlocks({
    events: [...events].sort((a, b) => compareKeys(eventKey(a), eventKey(b))),
    startSeq: opts.startSeq ?? null,
    floor: opts.floor === undefined || opts.floor === null ? null : s(opts.floor),
    trailing: opts.trailing ?? true,
    working: opts.working ?? false,
    now: s(opts.now ?? 10_000),
  });

test("everything between two thread messages is one block, either party's message splitting it", () => {
  const blocks = sweep([
    inbound(1, 0),
    turn("a", 10),
    result(12),
    turn("b", 20, 2),
    outbound(2, 25),
    result(26),
    turn("c", 40),
    result(41),
    inbound(3, 100),
    arrival(4, 110),
    turn("d", 120),
    result(125),
  ]);
  assert.deepEqual([...blocks.keys()], [1, 2, 3]);
  const first = blocks.get(1)!;
  assert.deepEqual(first.members, [
    { type: "turn", id: "a" },
    { type: "turn", id: "b" },
  ]);
  assert.equal(first.toolCalls, 3);
  assert.equal(first.usage.calls, 2);
  // a: from Ankur's message (0) to its result (12); b: from 12 to its result logged after the reply (26).
  assert.equal(first.activeUs, s(26) - s(0));
  assert.deepEqual([first.fromAt, first.toAt], [s(0), s(26)]);
  // c begins at the reply's result (26), the event before it, and ends with its own result.
  assert.equal(blocks.get(2)!.activeUs, s(41) - s(26));
  const third = blocks.get(3)!;
  assert.deepEqual(third.members, [
    { type: "message", id: "m-4" },
    { type: "turn", id: "d" },
  ]);
  assert.equal(third.activeUs, s(125) - s(110), "the turn begins at the arrival that woke the agent, not at Ankur's message");
  assert.deepEqual([third.running, third.failed], [false, false]);
});

test("idle time between stretches of work is left out", () => {
  const blocks = sweep([inbound(1, 0), turn("a", 5), result(6), arrival(2, 500), turn("b", 510), result(512)]);
  assert.equal(blocks.get(1)!.activeUs, s(6) - s(0) + (s(512) - s(500)));
  assert.deepEqual([blocks.get(1)!.fromAt, blocks.get(1)!.toAt], [s(0), s(512)]);
});

test("work before the first thread message is work-start, and the floor starts the span's first turn", () => {
  const blocks = sweep([turn("a", 10), result(11), inbound(5, 20)], { floor: 8 });
  assert.equal(blocks.get(null)!.activeUs, s(11) - s(8));
  assert.equal(workId(null), "work-start");
  assert.equal(workId(5), "work-5");
});

test("a span that opens inside a block keys its first block by startSeq", () => {
  const blocks = sweep([turn("a", 10), result(11)], { startSeq: 7, floor: 9 });
  assert.deepEqual([...blocks.keys()], [7]);
});

test("the trailing block runs while the agent works: it exists with no entry and counts its time to now", () => {
  const empty = sweep([outbound(1, 0), inbound(2, 50)], { working: true, now: 80 });
  const running = empty.get(2)!;
  assert.deepEqual([running.running, running.toAt, running.members.length], [true, null, 0]);
  assert.equal(running.activeUs, s(80) - s(50));
  assert.equal(running.fromAt, s(50));

  const busy = sweep([inbound(1, 0), turn("a", 10), result(12), turn("b", 20)], { working: true, now: 30 });
  assert.equal(busy.get(1)!.activeUs, s(30) - s(0), "a tool still running counts to now");
  assert.equal(busy.get(1)!.running, true);

  const idle = sweep([inbound(1, 0), turn("a", 10), result(12)], { working: false });
  assert.equal(idle.get(1)!.running, false);
  const older = sweep([inbound(1, 0), turn("a", 10), result(12)], { working: true, trailing: false });
  assert.equal(older.get(1)!.running, false, "a span that ends at a later message never runs");
});

test("a block failed when its newest entry is a failure, and work after a failure clears it", () => {
  const blocks = sweep([inbound(1, 0), turn("a", 10), failure("f1", 15), inbound(2, 100), failure("f2", 101), inbound(3, 200), failure("f3", 205), arrival(4, 300), turn("b", 310)]);
  assert.equal(blocks.get(1)!.failed, true);
  assert.deepEqual(blocks.get(1)!.members.map((member) => member.type), ["turn", "failure"]);
  assert.equal(blocks.get(1)!.activeUs, s(10) - s(0), "a failure ends the open turn");
  assert.equal(blocks.get(2)!.failed, true, "a block can be only a failure");
  assert.equal(blocks.get(3)!.failed, false);
  const running = sweep([inbound(1, 0), failure("f", 5)], { working: true, now: 20 });
  assert.equal(running.get(1)!.failed, false, "a running block is not failed");
});

test("cursors encode a unit's key and read back; anything else is refused", () => {
  const id = "0b9f3a2e-1c4d-4e5f-8a6b-7c8d9e0f1a2b";
  for (const key of [
    { at: s(1), rank: 0 as const, tie: 42 },
    { at: s(2), rank: 1 as const, tie: id },
    { at: s(3), rank: 2 as const, tie: id },
  ]) {
    assert.deepEqual(decodeCursor(encodeCursor(key)), key);
  }
  for (const bad of ["", "abc", "12", "1.0.abc", `1.0.${id}`, "1.1.42", "1.3.42", "-1.0.4", `1.1.${id.toUpperCase()}`]) {
    assert.equal(decodeCursor(bad), undefined, bad);
  }
});

test("keys order by time, then messages by seq, turns, results and failures", () => {
  const events = [failure("f", 1), turn("t", 1), arrival(9, 1), inbound(3, 1), result(1), turn("u", 0)];
  events.sort((a, b) => compareKeys(eventKey(a), eventKey(b)));
  assert.deepEqual(
    events.map((event) => event.kind),
    ["turn", "mark", "arrival", "turn", "result", "failure"],
  );
});
