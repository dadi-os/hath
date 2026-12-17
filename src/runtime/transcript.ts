/**
 * In-process cache of durable messages. Hydrated from DB on boot; dies with the process.
 * Each agent's window (see window.ts) folds in the messages addressed to it from here; the
 * router is ephemeral and reads none.
 */

import type { MessageKind } from "../types/domain.js";

export type TranscriptEntry = {
  /** Durable messages.id when loaded from or written to the messages table. */
  id?: string;
  seq: number;
  fromAgentId: string | null;
  toAgentId: string | null;
  content: string;
  /** A report kind is hath's word to an agent and a reminder its own reminder firing; absent means message. */
  kind?: MessageKind;
  /** The title of the reminder a `reminder` message is from; null or absent otherwise. */
  reminderTitle?: string | null;
  createdAt: Date;
};

/** In-memory inbox of messages per agent, ordered by seq. */
export class TranscriptStore {
  private readonly inbox = new Map<string, TranscriptEntry[]>();

  /** Ingest a durable (or test) row into its recipient's inbox; a message to Ankur or an utterance has none. */
  ingest(row: TranscriptEntry): void {
    if (row.toAgentId === null) {
      return;
    }
    const inbound = this.inbox.get(row.toAgentId) ?? [];
    inbound.push(row);
    this.inbox.set(row.toAgentId, inbound);
  }

  /** Every message addressed to `agentId` after `afterSeq`, by seq. */
  inboundAfter(agentId: string, afterSeq: number): TranscriptEntry[] {
    return (this.inbox.get(agentId) ?? []).filter((row) => row.seq > afterSeq).sort((a, b) => a.seq - b.seq);
  }
}
