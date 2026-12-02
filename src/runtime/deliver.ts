import type { Db } from "../db/client.js";
import { insertMessage, stampMessageRun } from "../db/messages.js";
import type { EventBus } from "./events.js";
import type { RunActivity } from "./run-activity.js";
import type { WorkFeed } from "./work-feed.js";
import { resetWaitChecks, takeWatch } from "./watches.js";
import type { TranscriptEntry, TranscriptStore } from "./transcript.js";

/**
 * What a notice is about: a run that failed, a run a restart cut short, one of the agent's
 * browser or terminal helpers that finished, stopped, or needs an answer, the result of one of
 * its async tool calls, or a wait that timed out (the last four sent from the agent to itself,
 * see rewake.ts). A notice is hath's word, never chat, and never sent to Ankur.
 */
export type NoticeKind = "run_failed" | "run_interrupted" | "helper" | "tool" | "wait";

export type DeliverDeps = {
  db: Db;
  transcript: TranscriptStore;
  events: EventBus;
  /** Queue a run for the agent; returns the id of the run it opens or joins (see engine.ts). `openedBy` is the message that asks for it. */
  enqueue: (agentId: string, openedBy: string | null) => string;
  /** Cancels the model call the agent's running loop has out, so it reads what just arrived first (see engine.ts). */
  preempt: (agentId: string) => void;
  /** BRIDGE: removed once both apps read /thread (see tracked cleanup). Told of each message that opened or joined a run, so the run reports its new count (see run-activity.ts). */
  runActivity?: RunActivity;
  /** Told of each message that reaches an agent, so clients refetch its work (see work-feed.ts). */
  work?: WorkFeed;
  /** The id of the agent's run in progress, or null; stamped on its messages to Ankur. */
  runOf: (agentId: string) => string | null;
};

/**
 * Persist a human → agent message (from_agent_id null) and wake the recipient. Shared by POST
 * /messages and the router's send_message. The message is stamped with the run it opened or
 * joined, and cancels the model call in flight so the loop reads it first.
 */
export async function deliverUserMessage(deps: DeliverDeps, toAgentId: string, content: string): Promise<TranscriptEntry> {
  const row = await insertMessage(deps.db, { fromAgentId: null, toAgentId, content });
  deps.transcript.ingest(row);
  const id = requireId(row);
  await resetWaitChecks(deps.db, toAgentId);
  const runId = deps.enqueue(toAgentId, id);
  deps.preempt(toAgentId);
  await stampMessageRun(deps.db, id, runId);
  deps.runActivity?.touch(toAgentId, runId);
  deps.work?.touch(toAgentId);
  deps.events.emit({
    type: "message",
    agent_id: toAgentId,
    from_agent_id: null,
    to_agent_id: row.toAgentId,
    content: row.content,
    seq: row.seq,
    at: row.createdAt.toISOString(),
  });
  return row;
}

/**
 * Persist an agent → agent|Ankur message, hath's notice, or a reminder firing. Shared by send,
 * the reminder scheduler and hath's notices. Caller checks agent existence/active before calling.
 * A message to an agent wakes it and is stamped with the run it opened or joined; one to Ankur
 * is stamped with the sender's run.
 */
export async function deliverAgentMessage(
  deps: DeliverDeps,
  args: {
    fromAgentId: string;
    toAgentId: string | null;
    content: string;
    /** Set for hath's notice to an agent, instead of a message it wrote. */
    notice?: NoticeKind;
    /** Set for a reminder firing (from the agent to itself): the reminder's title, null when it has none. */
    reminder?: { title: string | null };
  },
): Promise<TranscriptEntry> {
  const runId = args.toAgentId === null ? deps.runOf(args.fromAgentId) : null;
  const row = await insertMessage(deps.db, {
    fromAgentId: args.fromAgentId,
    toAgentId: args.toAgentId,
    content: args.content,
    ...(args.notice !== undefined ? { kind: "notice" as const } : {}),
    ...(args.reminder !== undefined ? { kind: "reminder" as const, reminderTitle: args.reminder.title } : {}),
    runId,
  });
  deps.transcript.ingest(row);
  const id = requireId(row);
  let stamped = runId;
  if (row.toAgentId !== null) {
    await takeWatch(deps.db, row.toAgentId, args.fromAgentId);
    if (args.notice !== "wait") {
      await resetWaitChecks(deps.db, row.toAgentId);
    }
    stamped = deps.enqueue(row.toAgentId, id);
    await stampMessageRun(deps.db, id, stamped);
    deps.runActivity?.touch(row.toAgentId, stamped);
    deps.work?.touch(row.toAgentId);
  }
  deps.events.emit({
    type: "message",
    agent_id: row.toAgentId ?? args.fromAgentId,
    from_agent_id: args.fromAgentId,
    to_agent_id: row.toAgentId,
    content: row.content,
    seq: row.seq,
    ...(row.kind === "notice" ? { kind: "notice" as const } : {}),
    ...(row.kind === "reminder" ? { kind: "reminder" as const } : {}),
    at: row.createdAt.toISOString(),
  });
  return row;
}

function requireId(row: TranscriptEntry): string {
  if (row.id === undefined) {
    throw new Error("durable message missing id");
  }
  return row.id;
}
