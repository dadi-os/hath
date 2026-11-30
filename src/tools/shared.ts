/** Shared tool result helpers and agent lookup used by handlers. */

import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents } from "../db/schema.js";
import { HathError } from "../errors.js";
import type { DwarImageBlock, DwarTextBlock, WakeOrigin } from "../types/domain.js";
import type { WakeActivity } from "../runtime/wake-activity.js";
import type { EventBus } from "../runtime/events.js";
import type { RunLocks } from "../runtime/locks.js";
import type { TranscriptStore } from "../runtime/transcript.js";
import type { DwarClient } from "../dwar/client.js";
import type { GharClient } from "../ghar/client.js";
import type { NasClient } from "../nas/client.js";
import type { YaadClient } from "../yaad/client.js";
import type { DeviceGateway } from "../runtime/devices.js";
import type { HostSessions } from "../runtime/sessions.js";
import type { FileStore } from "../runtime/files.js";
import type { ToolDebounce } from "../runtime/tool-debounce.js";

export type ToolExecResult = {
  /** The result as text: what the log, the wake views and events store. Never holds image bytes. */
  content: string;
  /**
   * What the model reads when it differs from `content`: text and images (a tool the model
   * looks at). It goes to Dwar and stays in the wake's memory only; `content` is what is stored.
   */
  modelContent?: Array<DwarTextBlock | DwarImageBlock>;
  isError: boolean;
  /** Extra fields merged into the durable tool_result log row. */
  audit: Record<string, unknown>;
  /**
   * Set on a successful read of state that a newer read makes stale (a tab's tree, a page's
   * text, a terminal's screen): the wake shows only the newest result under each key.
   */
  state?: string;
};

/** Who is invoking a tool: an agents-row kebab id, or the router. */
export type ToolCallerKind = "agent" | "router";

export type ToolContext = {
  db: Db;
  /** Agent kebab-case id when `callerKind` is `agent`; null for `router`. */
  callerId: string | null;
  /** Which kind of caller this is; `router` when `callerId` is null. */
  callerKind: ToolCallerKind;
  yaad: YaadClient;
  ghar: GharClient;
  nas: NasClient;
  dwar: DwarClient;
  devices: DeviceGateway;
  locks: RunLocks;
  transcript: TranscriptStore;
  events: EventBus;
  sessions: HostSessions;
  /** The box folder hath keeps files in, and the Nas that writes them (see runtime/files.ts). */
  files: FileStore;
  /** The id of the model's tool call being run, or null outside one. */
  callId: string | null;
  /** Keeps `work` running, and counted by waitUntilIdle, after the tool call that started it has returned. A failure is logged. */
  background: (work: Promise<void>) => void;
  toolDebounce: ToolDebounce;
  enqueue: (agentId: string, reason?: string, origin?: WakeOrigin) => string;
  /** Cancels the model call the agent's running loop has out, when its wake is on the job (see runtime/engine.ts). */
  preempt: (agentId: string, jobId: string) => void;
  /** Told of each message that opens or joins a wake (see runtime/wake-activity.ts). */
  wakeActivity?: WakeActivity;
  /** The id of the caller's current wake, or null for the router. */
  wakeId: string | null;
  /** The job the caller's wake is on (see runtime/job-of.ts), or null when the wake is no job's. */
  jobId: string | null;
  /** `runtime.answer_by_minutes`. */
  answerByMinutes: number;
  /** `runtime.prompt_ceiling_tokens` and `runtime.activity_ceiling_share`: the room an activity list may take. */
  promptCeilingTokens: number;
  activityCeilingShare: number;
};

/**
 * Longest message one agent may send another. Findings go in a few lines and raw
 * output travels as a file its message links; messages to Ankur are not capped.
 */
export const AGENT_MESSAGE_MAX_CHARS = 4000;

/**
 * requireWithinAgentMessageLimit rejects `content` to another agent with `message_too_long` when it
 * passes AGENT_MESSAGE_MAX_CHARS; any length may go to Ankur (`toAgentId` null).
 */
export function requireWithinAgentMessageLimit(toAgentId: string | null, content: string): void {
  if (toAgentId === null || content.length <= AGENT_MESSAGE_MAX_CHARS) {
    return;
  }
  throw new HathError(
    422,
    "message_too_long",
    `Not sent: this message to ${toAgentId} is ${content.length} characters; agent-to-agent messages stop at ${AGENT_MESSAGE_MAX_CHARS}. Save the long detail as a file in the folder it is about and send a short message with its link, [name](box:///absolute/path).`,
  );
}

/** A tool result the model sees as an error. */
export function fail(message: string): ToolExecResult {
  return { content: message, isError: true, audit: {} };
}

/** A successful tool result: `value` as JSON, plus fields for the audit log. */
export function ok(value: unknown, audit: Record<string, unknown> = {}): ToolExecResult {
  return { content: JSON.stringify(value), isError: false, audit };
}

/** Fail when a tool needs an agents-row caller (`callerId` null for router/user). */
export function failWithoutAgentIdentity(): ToolExecResult {
  return fail("this tool needs an agent identity");
}

/** Load an agent row or throw `404 not_found`. */
export async function requireAgent(db: Db, id: string) {
  const rows = await db.select().from(agents).where(eq(agents.id, id));
  const row = rows[0];
  if (!row) {
    throw new HathError(404, "not_found", `agent ${id} not found`);
  }
  return row;
}

/**
 * Load an agent that has not been retired, or throw `404 not_found` /
 * `409 retired`. A retired agent does not act and cannot be messaged until its
 * parent reactivates it with manage_agent.
 */
export async function requireActiveAgent(db: Db, id: string) {
  const row = await requireAgent(db, id);
  if (!row.active) {
    throw new HathError(409, "retired", `agent ${id} is retired`);
  }
  return row;
}

/** True when err (or a nested cause) is Postgres unique_violation `23505`. */
export function isUniqueViolation(err: unknown): boolean {
  let current: unknown = err;
  for (let i = 0; i < 4; i++) {
    if (
      typeof current === "object" &&
      current !== null &&
      "code" in current &&
      (current as { code: unknown }).code === "23505"
    ) {
      return true;
    }
    if (typeof current === "object" && current !== null && "cause" in current) {
      current = (current as { cause: unknown }).cause;
      continue;
    }
    break;
  }
  return false;
}
