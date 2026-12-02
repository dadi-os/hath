import assert from "node:assert/strict";
import { test } from "node:test";
import { groupWork, parseWorkId, toWorkItem, workId, type ThreadMark, type WorkPass, type WorkTurn } from "../src/timeline.js";

/** Seconds into the fixture, as epoch microseconds. */
const s = (seconds: number) => 1_800_000_000_000_000 + seconds * 1_000_000;
const usage = { input_tokens: 10, output_tokens: 2, cache_write: 1, cache_read: 100 };

const inbound = (seq: number, at: number): ThreadMark => ({ seq, at: s(at), inbound: true });
const outbound = (seq: number, at: number): ThreadMark => ({ seq, at: s(at), inbound: false });
const pass = (id: string, start: number, end: number | null, failed = false): WorkPass => ({
  id,
  startedAt: s(start),
  endedAt: end === null ? null : s(end),
  failed,
});
let turnCount = 0;
const turn = (runId: string | null, at: number, toolCalls = 1): WorkTurn => ({
  id: `turn-${(turnCount += 1)}`,
  runId,
  at: s(at),
  usage,
  toolCalls,
});

const group = (args: { marks: ThreadMark[]; passes?: WorkPass[]; turns?: WorkTurn[]; arrivals?: Array<{ id: string; runId: string | null; at: number }>; now?: number }) =>
  groupWork({
    marks: args.marks,
    passes: args.passes ?? [],
    turns: args.turns ?? [],
    arrivals: (args.arrivals ?? []).map((arrival) => ({ ...arrival, at: s(arrival.at) })),
    now: s(args.now ?? 10_000),
  });

test("work lands between the thread messages it falls between, the trailing block after the last", () => {
  const blocks = group({
    marks: [inbound(1, 0), outbound(2, 100), inbound(3, 200)],
    passes: [pass("a", 1, 60), pass("b", 201, 230)],
    turns: [turn("a", 10), turn("a", 50, 2), turn("b", 220)],
  });
  assert.deepEqual([...blocks.keys()], [1, 3]);
  const first = toWorkItem(blocks.get(1)!);
  assert.deepEqual(first, {
    type: "work",
    id: "work-1",
    from_at: new Date(s(1) / 1000).toISOString(),
    to_at: new Date(s(60) / 1000).toISOString(),
    active_ms: 59_000,
    tool_calls: 3,
    usage: { calls: 2, input_tokens: 20, output_tokens: 4, cache_write: 2, cache_read: 200 },
    running: false,
    failed: false,
  });
  assert.equal(blocks.get(3)!.members.length, 1);
});

test("a run that spans the agent's own message stays in the block where it started", () => {
  // The agent replies at 30 and its closing turn (a yield) is written after the reply.
  const blocks = group({
    marks: [inbound(1, 0), outbound(2, 30)],
    passes: [pass("a", 1, 40)],
    turns: [turn("a", 20), turn("a", 35, 0)],
  });
  assert.deepEqual([...blocks.keys()], [1]);
  const block = blocks.get(1)!;
  assert.equal(block.usage.calls, 2);
  assert.equal(block.toolCalls, 1);
  assert.equal(block.activeUs, 39_000_000);
});

test("Ankur's message during a run cuts it: what follows lands after his message", () => {
  const blocks = group({
    marks: [inbound(1, 0), inbound(2, 100)],
    passes: [pass("a", 1, 160)],
    turns: [turn("a", 50), turn("a", 120), turn("a", 150)],
  });
  assert.deepEqual([...blocks.keys()], [1, 2]);
  assert.equal(blocks.get(1)!.activeUs, 99_000_000);
  assert.equal(blocks.get(1)!.usage.calls, 1);
  assert.equal(blocks.get(2)!.activeUs, 60_000_000);
  assert.equal(blocks.get(2)!.usage.calls, 2);
});

test("active_ms sums the stretches of work, not the idle gaps between them", () => {
  const blocks = group({
    marks: [inbound(1, 0)],
    passes: [pass("a", 10, 20), pass("b", 1000, 1005)],
    turns: [turn("a", 15), turn("b", 1002)],
  });
  const block = toWorkItem(blocks.get(1)!);
  assert.equal(block.active_ms, 15_000);
  assert.equal(block.from_at, new Date(s(10) / 1000).toISOString());
  assert.equal(block.to_at, new Date(s(1005) / 1000).toISOString());
});

test("no empty blocks: a run that logged nothing and ended cleanly leaves nothing", () => {
  const blocks = group({ marks: [inbound(1, 0), outbound(2, 50)], passes: [pass("a", 60, 61)] });
  assert.equal(blocks.size, 0);
});

test("a run that failed before writing a turn still shows, as failed", () => {
  const blocks = group({ marks: [inbound(1, 0)], passes: [pass("a", 1, 3, true)] });
  const block = toWorkItem(blocks.get(1)!);
  assert.equal(block.failed, true);
  assert.equal(block.usage.calls, 0);
});

test("failed follows the block's latest run: a later clean run clears it", () => {
  const blocks = group({
    marks: [inbound(1, 0)],
    passes: [pass("a", 1, 5, true), pass("b", 10, 20)],
    turns: [turn("a", 2), turn("b", 15)],
  });
  assert.equal(blocks.get(1)!.failed, false);
  const later = group({
    marks: [inbound(1, 0)],
    passes: [pass("a", 1, 5), pass("b", 10, 20, true)],
    turns: [turn("a", 2), turn("b", 15)],
  });
  assert.equal(later.get(1)!.failed, true);
});

test("running marks the block the work in progress lands in, with no end and time counted to now", () => {
  const blocks = group({
    marks: [inbound(1, 0), outbound(2, 30)],
    passes: [pass("a", 1, null)],
    turns: [turn("a", 10)],
    now: 100,
  });
  const block = toWorkItem(blocks.get(1)!);
  assert.equal(block.running, true);
  assert.equal(block.to_at, null);
  assert.equal(block.active_ms, 99_000);
});

test("a running run with nothing written yet already shows its block", () => {
  const blocks = group({ marks: [inbound(1, 0)], passes: [pass("a", 1, null)], now: 5 });
  assert.equal(toWorkItem(blocks.get(1)!).running, true);
  assert.equal(blocks.get(1)!.members.length, 0);
});

test("yield calls are not counted: a turn of only yield counts as a call with no tool calls", () => {
  const blocks = group({ marks: [], passes: [pass("a", 1, 10)], turns: [turn("a", 5, 0)] });
  const block = toWorkItem(blocks.get(null)!);
  assert.equal(block.id, "work-start");
  assert.equal(block.tool_calls, 0);
  assert.equal(block.usage.calls, 1);
});

test("arrivals ride in the block of their run, ordered before a turn of the same time; the opener lands in the run's first piece", () => {
  const blocks = group({
    marks: [inbound(1, 0)],
    passes: [pass("a", 10, 30)],
    turns: [turn("a", 20)],
    arrivals: [
      { id: "reminder", runId: "a", at: 9 },
      { id: "peer", runId: "a", at: 20 },
    ],
  });
  assert.deepEqual(
    blocks.get(1)!.members.map((member) => [member.type, member.id]),
    [
      ["message", "reminder"],
      ["message", "peer"],
      ["turn", blocks.get(1)!.members[2]!.id],
    ],
  );
});

test("rows from before runs were stamped land by their own time, with no time counted", () => {
  const blocks = group({ marks: [inbound(1, 0), outbound(2, 50)], turns: [turn(null, 10), turn(null, 60)] });
  assert.deepEqual([...blocks.keys()], [1, 2]);
  assert.equal(blocks.get(1)!.activeUs, 0);
});

test("work ids round-trip and refuse anything else", () => {
  assert.equal(workId(42), "work-42");
  assert.equal(parseWorkId("work-42"), 42);
  assert.equal(parseWorkId("work-start"), null);
  for (const bad of ["work-0", "work-", "work-1x", "42", "work-01"]) {
    assert.equal(parseWorkId(bad), undefined, bad);
  }
});
