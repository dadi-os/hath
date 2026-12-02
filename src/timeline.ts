/**
 * The thread timeline (docs/thread-api.md): an agent's thread messages and, between them, its work
 * bunched into blocks. This module is the pure grouping: rows in, blocks out. Times are
 * microseconds since the epoch, as Postgres keeps them, so a boundary never moves by rounding.
 */

import type { WorkItem, WorkUsage } from "./types/domain.js";

/** A thread message as a boundary: `inbound` when Ankur sent it to the agent. */
export type ThreadMark = { seq: number; at: number; inbound: boolean };

/** One stretch of the agent's work (an internal run): `endedAt` null while it runs. */
export type WorkPass = { id: string; startedAt: number; endedAt: number | null; failed: boolean };

/** One model turn (a `response` row) reduced to what a block sums; `toolCalls` leaves `yield` out. */
export type WorkTurn = {
  id: string;
  runId: string | null;
  at: number;
  usage: Omit<WorkUsage, "calls">;
  toolCalls: number;
};

/** A message that reached the agent and is no thread message (another agent's, a reminder, a notice). */
export type WorkArrival = { id: string; runId: string | null; at: number };

/** A block's member, in time order: the rows its detail shows. */
export type WorkMember = { type: "turn" | "message"; id: string; at: number };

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
  members: WorkMember[];
};

/** A piece of a pass: the pass cut at Ankur's messages that arrived while it ran. */
type Piece = {
  pass: WorkPass;
  start: number;
  /** Null while the pass runs and this is its last piece. */
  end: number | null;
  last: boolean;
  turns: WorkTurn[];
  arrivals: WorkArrival[];
};

/** workId is a block's API id: `work-<seq>` of the message it follows, or `work-start`. */
export function workId(afterSeq: number | null): string {
  return afterSeq === null ? "work-start" : `work-${afterSeq}`;
}

/** parseWorkId reads a `workId` back: the seq, null for `work-start`, or undefined when it is no work id. */
export function parseWorkId(id: string): number | null | undefined {
  if (id === "work-start") {
    return null;
  }
  const match = /^work-([1-9][0-9]{0,15})$/.exec(id);
  return match ? Number(match[1]) : undefined;
}

/**
 * groupWork bunches an agent's work into blocks between thread messages, keyed by the seq of the
 * message each follows (null before the first of `marks`). A pass's work lands in the block where
 * it began; Ankur's message that arrives while it runs cuts it, and what follows lands after his
 * message. The agent's own messages never cut work. A piece of a pass counts when it holds a turn,
 * or it is the pass's last and the pass runs or failed; a pass with no such piece leaves nothing.
 * Turns and arrivals with no known pass land by their own time. `marks` must be in time order.
 */
export function groupWork(input: {
  marks: ThreadMark[];
  passes: WorkPass[];
  turns: WorkTurn[];
  arrivals: WorkArrival[];
  now: number;
}): Map<number | null, WorkBlock> {
  const { marks, now } = input;
  const inbound = marks.filter((mark) => mark.inbound).map((mark) => mark.at);
  const pieces = new Map<string, Piece[]>();
  for (const pass of input.passes) {
    const end = pass.endedAt ?? now;
    const cuts = inbound.filter((at) => at > pass.startedAt && at < end);
    const starts = [pass.startedAt, ...cuts];
    pieces.set(
      pass.id,
      starts.map((start, index) => {
        const last = index === starts.length - 1;
        return { pass, start, end: last ? pass.endedAt : starts[index + 1]!, last, turns: [], arrivals: [] };
      }),
    );
  }
  const pieceAt = (runId: string | null, at: number): Piece | undefined => {
    const list = runId === null ? undefined : pieces.get(runId);
    return list === undefined ? undefined : (lastWhere(list, (piece) => piece.start <= at) ?? list[0]);
  };

  const blocks = new Map<number | null, WorkBlock>();
  const blockAt = (anchor: number): WorkBlock => {
    const key = lastWhere(marks, (mark) => mark.at <= anchor)?.seq ?? null;
    let block = blocks.get(key);
    if (block === undefined) {
      block = {
        afterSeq: key,
        fromAt: anchor,
        toAt: anchor,
        activeUs: 0,
        toolCalls: 0,
        usage: { calls: 0, input_tokens: 0, output_tokens: 0, cache_write: 0, cache_read: 0 },
        running: false,
        failed: false,
        members: [],
      };
      blocks.set(key, block);
    }
    return block;
  };
  const addTurn = (block: WorkBlock, turn: WorkTurn) => {
    block.toolCalls += turn.toolCalls;
    block.usage.calls += 1;
    block.usage.input_tokens += turn.usage.input_tokens;
    block.usage.output_tokens += turn.usage.output_tokens;
    block.usage.cache_write += turn.usage.cache_write;
    block.usage.cache_read += turn.usage.cache_read;
    block.members.push({ type: "turn", id: turn.id, at: turn.at });
  };

  const loose: Array<{ turn: WorkTurn } | { arrival: WorkArrival }> = [];
  for (const turn of input.turns) {
    const piece = pieceAt(turn.runId, turn.at);
    if (piece === undefined) {
      loose.push({ turn });
    } else {
      piece.turns.push(turn);
    }
  }
  for (const arrival of input.arrivals) {
    const piece = pieceAt(arrival.runId, arrival.at);
    if (piece === undefined) {
      loose.push({ arrival });
    } else {
      piece.arrivals.push(arrival);
    }
  }

  /** Per block, the latest-starting final piece in it, which decides `failed`. */
  const finals = new Map<WorkBlock, Piece>();
  for (const list of pieces.values()) {
    for (const piece of list) {
      const counts = piece.turns.length > 0 || (piece.last && (piece.pass.endedAt === null || piece.pass.failed));
      if (!counts) {
        continue;
      }
      const block = blockAt(piece.start);
      block.fromAt = Math.min(block.fromAt, piece.start);
      block.toAt = block.toAt === null || piece.end === null ? null : Math.max(block.toAt, piece.end);
      block.activeUs += (piece.end ?? now) - piece.start;
      block.running ||= piece.last && piece.pass.endedAt === null;
      piece.turns.forEach((turn) => addTurn(block, turn));
      piece.arrivals.forEach((arrival) => block.members.push({ type: "message", id: arrival.id, at: arrival.at }));
      if (piece.last && (finals.get(block)?.start ?? -Infinity) < piece.start) {
        finals.set(block, piece);
      }
    }
  }
  for (const entry of loose) {
    if ("turn" in entry) {
      const block = blockAt(entry.turn.at);
      block.fromAt = Math.min(block.fromAt, entry.turn.at);
      block.toAt = block.toAt === null ? null : Math.max(block.toAt, entry.turn.at);
      addTurn(block, entry.turn);
    } else {
      const block = blocks.get(lastWhere(marks, (mark) => mark.at <= entry.arrival.at)?.seq ?? null);
      block?.members.push({ type: "message", id: entry.arrival.id, at: entry.arrival.at });
    }
  }
  for (const [block, piece] of finals) {
    block.failed = piece.pass.failed;
  }
  for (const block of blocks.values()) {
    block.members.sort((a, b) => a.at - b.at || (a.type === b.type ? (a.id < b.id ? -1 : 1) : a.type === "message" ? -1 : 1));
  }
  return blocks;
}

/** lastWhere is the last item of `items` that `test` accepts. */
function lastWhere<T>(items: readonly T[], test: (item: T) => boolean): T | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (test(items[index]!)) {
      return items[index];
    }
  }
  return undefined;
}

/** toWorkItem is a block as the thread serves it. */
export function toWorkItem(block: WorkBlock): WorkItem {
  return {
    type: "work",
    id: workId(block.afterSeq),
    from_at: isoOfMicros(block.fromAt),
    to_at: block.toAt === null ? null : isoOfMicros(block.toAt),
    active_ms: Math.round(block.activeUs / 1000),
    tool_calls: block.toolCalls,
    usage: block.usage,
    running: block.running,
    failed: block.failed,
  };
}

/** isoOfMicros is the ISO time (millisecond precision) of epoch microseconds. */
export function isoOfMicros(us: number): string {
  return new Date(Math.floor(us / 1000)).toISOString();
}
