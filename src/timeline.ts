/**
 * The thread's history (docs/thread-api.md): an agent's thread messages and, between them, its
 * work blocks. This module is the pure part: unit keys and cursors, and the sweep that turns a
 * span of history into blocks with their timing and totals. Times are microseconds since the
 * epoch, as Postgres keeps them, so a boundary never moves by rounding.
 */

import type { WorkUsage } from "./types/domain.js";

/**
 * Where a unit sits in the history: by time, then messages (by seq) before turns before failures
 * (`rank` 0, 1, 2), then `tie` (a message's seq, a row's id).
 */
export type UnitKey = { at: number; rank: 0 | 1 | 2; tie: number | string };

/** compareKeys orders two unit keys as the history does. */
export function compareKeys(a: UnitKey, b: UnitKey): number {
  if (a.at !== b.at) {
    return a.at - b.at;
  }
  if (a.rank !== b.rank) {
    return a.rank - b.rank;
  }
  if (typeof a.tie === "number" && typeof b.tie === "number") {
    return a.tie - b.tie;
  }
  return String(a.tie) < String(b.tie) ? -1 : String(a.tie) > String(b.tie) ? 1 : 0;
}

/** encodeCursor is the opaque `next_before` naming a unit: `<at>.<rank>.<tie>`. */
export function encodeCursor(key: UnitKey): string {
  return `${key.at}.${key.rank}.${key.tie}`;
}

const CURSOR = /^([0-9]{1,17})\.([012])\.([0-9]{1,16}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** decodeCursor reads a cursor back, or undefined when it is not one `encodeCursor` makes. */
export function decodeCursor(cursor: string): UnitKey | undefined {
  const match = CURSOR.exec(cursor);
  if (match === null) {
    return undefined;
  }
  const rank = Number(match[2]) as 0 | 1 | 2;
  const isSeq = /^[0-9]+$/.test(match[3]!);
  if ((rank === 0) !== isSeq) {
    return undefined;
  }
  return { at: Number(match[1]), rank, tie: isSeq ? Number(match[3]) : match[3]! };
}

/** workId is a block's API id: `work-<seq>` of the message it follows, or `work-start`. */
export function workId(afterSeq: number | null): string {
  return afterSeq === null ? "work-start" : `work-${afterSeq}`;
}

/** One event of a span of history, as the sweep reads it. */
export type HistoryEvent =
  /** A thread message; `inbound` when Ankur sent it to the agent. */
  | { kind: "mark"; seq: number; at: number; inbound: boolean }
  /** A message that reached the agent and is no thread message. */
  | { kind: "arrival"; id: string; seq: number; at: number }
  /** A model turn; `toolCalls` leaves `yield` out. */
  | { kind: "turn"; id: string; at: number; usage: Omit<WorkUsage, "calls">; toolCalls: number }
  /** A tool result row: it ends the turn before it. */
  | { kind: "result"; at: number }
  /** The agent's work stopped on an error. */
  | { kind: "failure"; id: string; at: number };

/** The key of an event; a result sorts after a turn of the same microsecond and before a failure. */
export function eventKey(event: HistoryEvent): UnitKey {
  switch (event.kind) {
    case "mark":
    case "arrival":
      return { at: event.at, rank: 0, tie: event.seq };
    case "turn":
      return { at: event.at, rank: 1, tie: event.id };
    case "result":
      return { at: event.at, rank: 1, tie: "~" };
    case "failure":
      return { at: event.at, rank: 2, tie: event.id };
  }
}

/** A block's entry: a turn, an arrival (a message) or a failure, by its row id. */
export type BlockMember = { type: "turn" | "message" | "failure"; id: string };

/** A work block before serialization; `afterSeq` is the thread message it follows, null for work before the first. */
export type WorkBlock = {
  afterSeq: number | null;
  fromAt: number;
  toAt: number | null;
  activeUs: number;
  toolCalls: number;
  usage: WorkUsage;
  running: boolean;
  failed: boolean;
  /** Its entries in time order: an entry's `ord` is its index. */
  members: BlockMember[];
};

/**
 * sweepBlocks walks a span of history in key order and returns its work blocks, keyed by the seq of
 * the thread message each follows (`startSeq` for work before the span's first mark). A turn's work
 * begins at the event before it (`floor` for the first, the newest log row or arrival before the
 * span) and ends with its last tool result. `trailing` says the span runs to now: when the agent is
 * `working`, its last block runs, existing even with no entry, and counts its time to `now`.
 * `events` must be in key order.
 */
export function sweepBlocks(input: {
  events: HistoryEvent[];
  startSeq: number | null;
  floor: number | null;
  trailing: boolean;
  working: boolean;
  now: number;
}): Map<number | null, WorkBlock> {
  const blocks = new Map<number | null, WorkBlock>();
  let key = input.startSeq;
  let last = input.floor;
  const blockOf = (afterSeq: number | null, at: number): WorkBlock => {
    let block = blocks.get(afterSeq);
    if (block === undefined) {
      block = {
        afterSeq,
        fromAt: at,
        toAt: at,
        activeUs: 0,
        toolCalls: 0,
        usage: { calls: 0, input_tokens: 0, output_tokens: 0, cache_write: 0, cache_read: 0 },
        running: false,
        failed: false,
        members: [],
      };
      blocks.set(afterSeq, block);
    }
    return block;
  };
  const span = (block: WorkBlock, from: number, to: number) => {
    block.fromAt = Math.min(block.fromAt, from);
    block.toAt = Math.max(block.toAt ?? to, to);
  };
  let open: { block: WorkBlock; start: number; end: number } | null = null;
  const close = () => {
    if (open !== null) {
      open.block.activeUs += open.end - open.start;
      span(open.block, open.start, open.end);
      open = null;
    }
  };
  for (const event of input.events) {
    switch (event.kind) {
      case "mark":
        key = event.seq;
        if (event.inbound) {
          last = Math.max(last ?? event.at, event.at);
        }
        break;
      case "arrival": {
        const block = blockOf(key, event.at);
        block.members.push({ type: "message", id: event.id });
        span(block, event.at, event.at);
        last = Math.max(last ?? event.at, event.at);
        break;
      }
      case "turn": {
        close();
        const block = blockOf(key, event.at);
        block.members.push({ type: "turn", id: event.id });
        block.toolCalls += event.toolCalls;
        block.usage.calls += 1;
        block.usage.input_tokens += event.usage.input_tokens;
        block.usage.output_tokens += event.usage.output_tokens;
        block.usage.cache_write += event.usage.cache_write;
        block.usage.cache_read += event.usage.cache_read;
        open = { block, start: Math.min(last ?? event.at, event.at), end: event.at };
        last = event.at;
        break;
      }
      case "result":
        if (open !== null) {
          open.end = Math.max(open.end, event.at);
        }
        last = Math.max(last ?? event.at, event.at);
        break;
      case "failure": {
        close();
        const block = blockOf(key, event.at);
        block.members.push({ type: "failure", id: event.id });
        span(block, event.at, event.at);
        last = Math.max(last ?? event.at, event.at);
        break;
      }
    }
  }
  close();
  if (input.trailing && input.working) {
    const since = Math.min(last ?? input.now, input.now);
    const block = blockOf(key, since);
    block.activeUs += input.now - since;
    block.fromAt = Math.min(block.fromAt, since);
    block.running = true;
    block.toAt = null;
  }
  for (const block of blocks.values()) {
    block.failed = !block.running && block.members.at(-1)?.type === "failure";
  }
  return blocks;
}

/** isoOfMicros is the ISO time (millisecond precision) of epoch microseconds. */
export function isoOfMicros(us: number): string {
  return new Date(Math.floor(us / 1000)).toISOString();
}
