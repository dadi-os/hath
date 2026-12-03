import type { Db } from "../db/client.js";
import { insertMessage } from "../db/messages.js";
import type { EventBus } from "./events.js";
import type { WorkFeed } from "./work-feed.js";
import { resetWaitChecks, takeWatch } from "./watches.js";
import type { TranscriptEntry, TranscriptStore } from "./transcript.js";

/**
 * What a notice is about: work that failed, work a restart cut short, one of the agent's
 * browser or terminal helpers that finished, stopped, or needs an answer, the result of one of
 * its async tool calls, or a wait that timed out (the last four sent from the agent to itself,
 * see rewake.ts). A notice is hath's word, never chat, and never sent to Ankur.
 */
export type NoticeKind = "work_failed" | "work_interrupted" | "helper" | "tool" | "wait";

export type DeliverDeps = {
  db: Db;
  transcript: TranscriptStore;
  events: EventBus;
  /** Queue a pass of the agent's work, starting its work when it has none (see engine.ts); `seq` is the message that asks for it. */
  enqueue: (agentId: string, seq: number | null) => void;
  /** Cancels the model call the agent's running loop has out, so it reads what just arrived first (see engine.ts). */
  preempt: (agentId: string) => void;
  /** Told of each message that reaches an agent, so clients refetch its work (see work-feed.ts). */
  work?: WorkFeed;
};

/**
 * Persist a human → agent message (from_agent_id null) and wake the recipient. Shared by POST
 * /messages and the router's send_message. It cancels the model call in flight so the loop reads
 * it first.
 */
export async function deliverUserMessage(deps: DeliverDeps, toAgentId: string, content: string): Promise<TranscriptEntry> {
  const row = await insertMessage(deps.db, { fromAgentId: null, toAgentId, content });
  deps.transcript.ingest(row);
  await resetWaitChecks(deps.db, toAgentId);
  deps.enqueue(toAgentId, row.seq);
  deps.preempt(toAgentId);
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
 * A message to an agent wakes it.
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
  const row = await insertMessage(deps.db, {
    fromAgentId: args.fromAgentId,
    toAgentId: args.toAgentId,
    content: args.content,
    ...(args.notice !== undefined ? { kind: "notice" as const } : {}),
    ...(args.reminder !== undefined ? { kind: "reminder" as const, reminderTitle: args.reminder.title } : {}),
  });
  deps.transcript.ingest(row);
  if (row.toAgentId !== null) {
    await takeWatch(deps.db, row.toAgentId, args.fromAgentId);
    if (args.notice !== "wait") {
      await resetWaitChecks(deps.db, row.toAgentId);
    }
    deps.enqueue(row.toAgentId, row.seq);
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
