/**
 * The one way news reaches an agent that is not asleep-safe on its own: a helper's report, an
 * async tool's result, a wait that timed out, work a restart cut short. Each is hath's word to
 * the agent, recorded from itself to itself, and wakes it whether it is running or idle. A
 * working agent reads it among its next arrivals; the pass queued behind finds nothing new and
 * ends without a model call.
 */

import type { TranscriptEntry } from "./transcript.js";
import type { ReportKind } from "../types/domain.js";
import { deliverAgentMessage, type DeliverDeps } from "./deliver.js";

/** rewake records `content` for `agentId` as a report of `kind`, from the agent to itself, and wakes it. */
export function rewake(deps: DeliverDeps, agentId: string, args: { content: string; kind: ReportKind }): Promise<TranscriptEntry> {
  return deliverAgentMessage(deps, { fromAgentId: agentId, toAgentId: agentId, content: args.content, report: args.kind });
}
