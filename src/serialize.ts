/** Map Drizzle agent/log/reminder rows to API snake_case records. */

import { z } from "zod";
import type { AgentLogRow, AgentRow, MessageRow, ReminderRow } from "./db/schema.js";
import { recurrenceKind } from "./runtime/reminders.js";
import type {
  AgentRecord,
  LogEvent,
  LogRecord,
  MessageRecord,
  ReminderRecord,
  RunEntry,
  RunOutcome,
  ToolCallRecord,
  ToolCallResult,
  TurnEntry,
} from "./types/domain.js";
import { HathError } from "./errors.js";

function parseLogEvent(value: string): LogEvent {
  if (value === "response" || value === "tool_result") {
    return value;
  }
  throw new HathError(500, "internal_error", `invalid log event in database: ${value}`);
}

/** Agent row without ephemeral `running` / `sessions` / `presence` (filled by routers). */
export function toAgentRecord(row: AgentRow): Omit<AgentRecord, "running" | "sessions" | "presence"> {
  return {
    id: row.id,
    /** Display alias of the immutable kebab-case id (desktop / roster compat). */
    name: row.id,
    system_prompt: row.systemPrompt,
    description: row.description,
    icon: row.icon,
    parent_agent_id: row.parentAgentId,
    active: row.active,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export function toLogRecord(row: AgentLogRow): LogRecord {
  return {
    id: row.id,
    agent_id: row.agentId,
    event: parseLogEvent(row.event),
    payload: row.payload,
    run_id: row.runId,
    created_at: row.createdAt.toISOString(),
  };
}

/** toReminderRecord is a reminder as GET /agents/:id/reminders returns it. */
export function toReminderRecord(row: ReminderRow): ReminderRecord {
  const recurrence = row.recurrence;
  return {
    id: row.id,
    agent_id: row.agentId,
    title: row.title,
    note: row.note,
    next_run_at: row.nextRunAt.toISOString(),
    recurrence:
      recurrence === null
        ? null
        : {
            kind: recurrenceKind(recurrence),
            at_local: recurrence.times,
            days: recurrence.days,
            every_minutes: recurrence.every_minutes,
            max_runs: recurrence.max_runs,
            until: recurrence.until ?? null,
          },
    runs: row.runs,
    last_run_at: row.lastRunAt?.toISOString() ?? null,
    active: row.active,
    created_at: row.createdAt.toISOString(),
  };
}

/** The most characters of one tool result a work or run detail carries; the whole row is `GET /agents/:id/logs/:log_id`. */
export const TOOL_RESULT_MAX_CHARS = 8_000;

/** Map a message row to the API record shared by run routes and tools. */
export function toMessageRecord(row: MessageRow): MessageRecord {
  return {
    id: row.id,
    seq: row.seq,
    kind: row.kind,
    from_agent_id: row.fromAgentId,
    to_agent_id: row.toAgentId,
    content: row.content,
    created_at: row.createdAt.toISOString(),
  };
}

/**
 * BRIDGE: removed once both apps read /thread (see tracked cleanup).
 * runOutcome derives where a run stands. `running` is a run still open; `failed` is an
 * `error` set; `waiting` is an ended run that left the agent's watch, a watch that began
 * during the run and is still standing (a watch is dropped when the awaited report or the
 * next run arrives, so only the latest run can be waiting); otherwise `yielded`.
 */
export function runOutcome(
  run: { startedAt: Date; endedAt: Date | null; error: string | null },
  watchSince: Date | null,
): RunOutcome {
  if (run.endedAt === null) {
    return "running";
  }
  if (run.error !== null) {
    return "failed";
  }
  if (watchSince !== null && watchSince >= run.startedAt && watchSince <= run.endedAt) {
    return "waiting";
  }
  return "yielded";
}

/**
 * BRIDGE: removed once both apps read /thread (see tracked cleanup).
 * isActivityTrimmed is true when an ended run has no activity rows and the agent's oldest
 * activity row is newer than the run's end: rows age out oldest first, so a run with
 * none that has nothing older around it lost them. An agent with no activity at all, or a
 * run with rows, is not trimmed.
 */
export function isActivityTrimmed(args: { endedAt: Date | null; activityRows: number; oldestActivityAt: Date | null }): boolean {
  return (
    args.endedAt !== null &&
    args.activityRows === 0 &&
    args.oldestActivityAt !== null &&
    args.oldestActivityAt.getTime() > args.endedAt.getTime()
  );
}

/** toToolCallResult cuts a tool result's content to {@link TOOL_RESULT_MAX_CHARS}; `head` is its first characters and `chars` its full length. */
export function toToolCallResult(args: { head: string; chars: number; isError: boolean }): ToolCallResult {
  return {
    content: args.head.slice(0, TOOL_RESULT_MAX_CHARS),
    is_error: args.isError,
    truncated: args.chars > TOOL_RESULT_MAX_CHARS,
    chars: args.chars,
  };
}

const usageNumber = z.number().default(0);
const responsePayload = z
  .object({
    content: z.array(z.object({ type: z.string() }).passthrough()),
    usage: z
      .object({
        input_tokens: usageNumber,
        output_tokens: usageNumber,
        cache_creation_input_tokens: usageNumber,
        cache_read_input_tokens: usageNumber,
      })
      .passthrough(),
  })
  .passthrough();
const thinkingBlock = z.object({ type: z.literal("thinking"), thinking: z.string() });
const textBlock = z.object({ type: z.literal("text"), text: z.string() });
const toolUseBlock = z.object({ type: z.literal("tool_use"), id: z.string(), name: z.string(), input: z.unknown() });

/** A tool result row reduced for a work or run detail: its id and the cut result. */
export type ToolResultRow = { logId: string; result: ToolCallResult };

/**
 * toTurnEntry maps one `response` log row to a timeline turn without its `ord`: usage, joined
 * thinking and text blocks (null when none), and each `tool_use` block paired
 * with its result in `results` by `tool_use_id` (null until the result is logged). Throws
 * `500 internal_error` for a row that is not a response payload.
 */
export function toTurnEntry(
  row: AgentLogRow,
  results: ReadonlyMap<string, ToolResultRow>,
): Omit<TurnEntry, "ord"> {
  const parsed = responsePayload.safeParse(row.payload);
  if (!parsed.success || row.agentId === null) {
    throw new HathError(500, "internal_error", `log ${row.id} is not an agent's response`);
  }
  const thinking: string[] = [];
  const text: string[] = [];
  const calls: ToolCallRecord[] = [];
  for (const block of parsed.data.content) {
    const think = thinkingBlock.safeParse(block);
    const say = textBlock.safeParse(block);
    const use = toolUseBlock.safeParse(block);
    if (think.success) {
      thinking.push(think.data.thinking);
    } else if (say.success) {
      text.push(say.data.text);
    } else if (use.success) {
      const found = results.get(use.data.id);
      calls.push({
        id: use.data.id,
        name: use.data.name,
        input: use.data.input,
        log_id: found?.logId ?? null,
        result: found?.result ?? null,
      });
    }
  }
  const { usage } = parsed.data;
  return {
    at: row.createdAt.toISOString(),
    type: "turn",
    usage: {
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      cache_write: usage.cache_creation_input_tokens,
      cache_read: usage.cache_read_input_tokens,
    },
    thinking: thinking.length > 0 ? thinking.join("\n\n") : null,
    text: text.length > 0 ? text.join("\n\n") : null,
    calls,
  };
}

type Unordered<T> = T extends unknown ? Omit<T, "ord"> : never;

/**
 * BRIDGE: removed once both apps read /thread (see tracked cleanup).
 * orderEntries merges a run's messages and turns into one timeline and numbers it from 0.
 * Entries sort by their time (millisecond ISO); ties keep the input order, so pass messages
 * in `seq` order and turns in log order: a message precedes a turn of the same millisecond,
 * messages by seq, turns by log time.
 */
export function orderEntries(messages: Unordered<RunEntry>[], turns: Unordered<RunEntry>[]): RunEntry[] {
  return [...messages, ...turns]
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    .map((entry, ord) => ({ ...entry, ord }) as RunEntry);
}
