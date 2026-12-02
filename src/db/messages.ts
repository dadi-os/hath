/** Durable message inserts, thread queries, and transcript hydrate helpers. */

import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { MessageKind } from "../types/domain.js";
import { HathError } from "../errors.js";
import type { Db } from "./client.js";
import { agents, messages, threadReads, type MessageRow } from "./schema.js";
import type { TranscriptEntry, TranscriptStore } from "../runtime/transcript.js";


/** Insert one durable message; return it as a transcript entry (stable seq). */
export async function insertMessage(
  db: Db,
  args: {
    fromAgentId: string | null;
    toAgentId: string | null;
    content: string;
    /** `notice` for hath's word, `reminder` for a reminder firing; message when left out. */
    kind?: MessageKind;
    /** The reminder's title, on a `reminder` message that has one. */
    reminderTitle?: string | null;
    /** The run it belongs to when known as it is written: on a message to Ankur, the sender's run. */
    runId?: string | null;
  },
): Promise<TranscriptEntry> {
  const [row] = await db
    .insert(messages)
    .values({
      id: randomUUID(),
      fromAgentId: args.fromAgentId,
      toAgentId: args.toAgentId,
      content: args.content,
      kind: args.kind ?? "message",
      reminderTitle: args.reminderTitle ?? null,
      runId: args.runId ?? null,
    })
    .returning();
  if (!row) {
    throw new Error("insert message returned no row");
  }
  return messageToTranscriptEntry(row);
}

/**
 * Store what Ankur said to the router as a `utterance` message (from and to null). It is
 * kept apart from every conversation: never in the transcript or a thread.
 */
export async function insertUtterance(db: Db, content: string): Promise<void> {
  await db.insert(messages).values({ id: randomUUID(), fromAgentId: null, toAgentId: null, content, kind: "utterance" });
}

/** Record the recipient's run message `id` opened or joined. */
export async function stampMessageRun(db: Db, id: string, runId: string): Promise<void> {
  await db.update(messages).set({ runId }).where(eq(messages.id, id));
}

/** Map a DB message row into a transcript entry. */
export function messageToTranscriptEntry(row: MessageRow): TranscriptEntry {
  return {
    id: row.id,
    seq: row.seq,
    fromAgentId: row.fromAgentId,
    toAgentId: row.toAgentId,
    content: row.content,
    kind: row.kind,
    reminderTitle: row.reminderTitle,
    createdAt: row.createdAt,
  };
}

/**
 * Load all durable messages (not utterances) into the in-process transcript cache (startup resume).
 */
export async function hydrateTranscript(db: Db, transcript: TranscriptStore): Promise<number> {
  const rows = await db.select().from(messages).where(ne(messages.kind, "utterance")).orderBy(asc(messages.seq));
  for (const row of rows) {
    transcript.ingest(messageToTranscriptEntry(row));
  }
  return rows.length;
}

/** Human↔agent filter: exactly one party is null. */
const humanThread = or(
  and(isNull(messages.fromAgentId), isNotNull(messages.toAgentId)),
  and(isNotNull(messages.fromAgentId), isNull(messages.toAgentId)),
);

export type ThreadSummary = {
  agent_id: string;
  agent_name: string;
  last_message: string;
  last_at: string;
  from_user: boolean;
  /** The agent's messages to Ankur after `read_seq`; notices are not counted. */
  unread: number;
  /** The last message Ankur has read in this thread; null until he reads it. */
  read_seq: number | null;
};

/**
 * Conversation summaries for human↔agent threads (desktop sidebar shape).
 * One row per active agent that has at least one human-thread message; a
 * retired agent's thread leaves the list (its history stays readable by id).
 */
export async function listThreads(db: Db): Promise<ThreadSummary[]> {
  const rows = await db
    .select()
    .from(messages)
    .where(humanThread)
    .orderBy(asc(messages.seq));

  const reads = await db.select().from(threadReads);
  const readSeqByAgent = new Map(reads.map((row) => [row.agentId, row.readSeq]));

  const byAgent = new Map<string, { summary: Omit<ThreadSummary, "agent_name"> }>();
  for (const row of rows) {
    const agentId = row.fromAgentId ?? row.toAgentId;
    if (!agentId) {
      throw new Error("human-thread message missing agent party");
    }
    const readSeq = readSeqByAgent.get(agentId) ?? null;
    const unseen = row.fromAgentId !== null && row.kind === "message" && (readSeq === null || row.seq > readSeq);
    const unread = (byAgent.get(agentId)?.summary.unread ?? 0) + (unseen ? 1 : 0);
    byAgent.set(agentId, {
      summary: {
        agent_id: agentId,
        last_message: row.content,
        last_at: row.createdAt.toISOString(),
        from_user: row.fromAgentId === null,
        unread,
        read_seq: readSeq,
      },
    });
  }

  const ids = [...byAgent.keys()];
  if (ids.length === 0) return [];

  const agentRows = await db
    .select({ id: agents.id, active: agents.active })
    .from(agents)
    .where(inArray(agents.id, ids));
  const activeById = new Map(agentRows.map((row) => [row.id, row.active]));

  return [...byAgent.values()]
    .filter(({ summary }) => {
      const active = activeById.get(summary.agent_id);
      if (active === undefined) {
        throw new Error(`thread agent missing: ${summary.agent_id}`);
      }
      return active;
    })
    .map(({ summary }) => ({ ...summary, agent_name: summary.agent_id }))
    .sort((a, b) => (a.last_at < b.last_at ? 1 : -1));
}

/**
 * Marks `agentId`'s thread read through `seq`, never moving the mark back, and
 * returns where it now stands with what is still unread.
 * @throws `422 invalid_request` when `seq` is past the thread's newest message.
 */
export async function markThreadRead(
  db: Db,
  agentId: string,
  seq: number,
): Promise<{ read_seq: number; unread: number }> {
  const [newest] = await db
    .select({ seq: sql<number | null>`max(${messages.seq})` })
    .from(messages)
    .where(and(humanThread, or(eq(messages.fromAgentId, agentId), eq(messages.toAgentId, agentId))));
  const newestSeq = newest?.seq;
  if (newestSeq === null || newestSeq === undefined || seq > Number(newestSeq)) {
    throw new HathError(422, "invalid_request", `seq ${seq} is past the newest message in ${agentId}'s thread`);
  }
  const [mark] = await db
    .insert(threadReads)
    .values({ agentId, readSeq: seq })
    .onConflictDoUpdate({
      target: threadReads.agentId,
      set: { readSeq: sql`greatest(${threadReads.readSeq}, excluded.read_seq)`, readAt: sql`now()` },
    })
    .returning({ readSeq: threadReads.readSeq });
  if (!mark) {
    throw new Error(`thread read mark for ${agentId} was not written`);
  }
  const [count] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(messages)
    .where(
      and(
        eq(messages.fromAgentId, agentId),
        isNull(messages.toAgentId),
        eq(messages.kind, "message"),
        gt(messages.seq, mark.readSeq),
      ),
    );
  if (!count) {
    throw new Error(`unread count for ${agentId} returned no row`);
  }
  return { read_seq: mark.readSeq, unread: count.n };
}

export type HumanMessageRecord = {
  id: string;
  seq: number;
  from_agent_id: string | null;
  to_agent_id: string | null;
  content: string;
  /** notice: hath's word, shown as a system line, never as the agent's message. */
  kind: MessageKind;
  created_at: string;
};

/**
 * Human↔agent messages for one agent, oldest first. With `since_seq` (exclusive)
 * it pages forward from that seq; without it, it returns the newest `limit` rows
 * so a long thread opens on its latest messages. `limit` defaults to 200 via the
 * route schema.
 */
export async function listHumanMessages(
  db: Db,
  agentId: string,
  opts: { sinceSeq?: number; limit: number },
): Promise<HumanMessageRecord[]> {
  const party = or(eq(messages.fromAgentId, agentId), eq(messages.toAgentId, agentId));
  const rows =
    opts.sinceSeq !== undefined
      ? await db
          .select()
          .from(messages)
          .where(and(party, humanThread, gt(messages.seq, opts.sinceSeq)))
          .orderBy(asc(messages.seq))
          .limit(opts.limit)
      : (
          await db
            .select()
            .from(messages)
            .where(and(party, humanThread))
            .orderBy(desc(messages.seq))
            .limit(opts.limit)
        ).reverse();
  return rows.map((row) => ({
    id: row.id,
    seq: row.seq,
    from_agent_id: row.fromAgentId,
    to_agent_id: row.toAgentId,
    content: row.content,
    kind: row.kind,
    created_at: row.createdAt.toISOString(),
  }));
}

/** What {@link searchMessages} narrows by; every field but `agentId` is optional. */
export type MessageSearch = {
  /** Whose history: messages this agent sent or received. */
  agentId: string;
  /** The other party: an agent id, or null for Ankur. Omit for every party. */
  party?: string | null;
  /** Case-insensitive text the content contains. */
  text?: string;
  since?: Date;
  before?: Date;
  /** Add the router's utterances (from and to null), which belong to no agent. */
  includeUtterances?: boolean;
  limit: number;
};

/**
 * searchMessages reads message history newest first (by seq). Utterances stay out unless
 * `includeUtterances` is set; `since` is exclusive and `before` exclusive.
 */
export async function searchMessages(db: Db, opts: MessageSearch): Promise<MessageRow[]> {
  const mine = or(eq(messages.fromAgentId, opts.agentId), eq(messages.toAgentId, opts.agentId));
  const withParty =
    opts.party === undefined
      ? mine
      : opts.party === null
        ? or(
            and(eq(messages.fromAgentId, opts.agentId), isNull(messages.toAgentId)),
            and(isNull(messages.fromAgentId), eq(messages.toAgentId, opts.agentId)),
          )
        : or(
            and(eq(messages.fromAgentId, opts.agentId), eq(messages.toAgentId, opts.party)),
            and(eq(messages.fromAgentId, opts.party), eq(messages.toAgentId, opts.agentId)),
          );
  const scope = opts.includeUtterances === true ? or(withParty, eq(messages.kind, "utterance")) : and(withParty, ne(messages.kind, "utterance"));
  return db
    .select()
    .from(messages)
    .where(
      and(
        scope,
        opts.text !== undefined ? sql`${messages.content} ILIKE ${`%${opts.text}%`}` : undefined,
        opts.since !== undefined ? gt(messages.createdAt, opts.since) : undefined,
        opts.before !== undefined ? lt(messages.createdAt, opts.before) : undefined,
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(opts.limit);
}
