import type { AgentIcon } from "../agent-icon.js";
/**
 * response: one model call's full output, blocks in provider order (thinking,
 * text, tool_use), logged before its tools run. tool_result: one tool's outcome,
 * with the tool name and audit fields. Messages live in `messages`, not the log.
 */
export type LogEvent = "response" | "tool_result";

/** One browser or terminal task in Nas that an agent owns or last steered. */
export type AgentSession = {
  /** The task's address, such as `task/browser/3`. */
  id: string;
  kind: "browser" | "terminal";
  status: "working" | "paused" | "idle" | "asking" | "asleep" | "stopped";
  purpose: string;
  /** The page a browser is on, or the directory and files a terminal has touched. */
  current: string;
  last_activity: string;
};

/** The helper tasks this agent owns or last steered (see runtime/sessions.ts). */
export type AgentSessions = {
  tasks: AgentSession[];
};

/**
 * What an agent is doing, as Hath derives it with no model call (see runtime/presence.ts), so the
 * clients show the same thing without re-deriving it from `running`, `sessions` and the thread.
 */
export type AgentPresence = {
  /** working (it has a run in progress), waiting (its last run ended with asks or helper tasks pending: it has a watch), else idle. */
  state: "working" | "waiting" | "idle";
  /** One short sentence from the step in flight or what it waits on; null when idle or nothing is known. */
  activity: string | null;
  /** What it waits on, in the watch's order; empty unless waiting. */
  waiting_on: PresenceTarget[];
  /** When it entered `state`: the run's start, or when its last run ended waiting; null when idle. */
  since: string | null;
};

/** One thing a waiting agent waits on: another agent, or a helper task with what Nas says of it now. */
export type PresenceTarget =
  | { kind: "agent"; agent_id: string }
  | {
      kind: "helper";
      /** The task's address, such as `task/browser/3f2a`. */
      task: string;
      helper: "browser" | "terminal";
      /** Null when Nas no longer lists the task. */
      status: AgentSession["status"] | null;
      /** The host of the page in front, for a browser; null when there is none. */
      host: string | null;
    };

/** What an agent is waiting on, and since when (see runtime/watches.ts). */
export type AgentWaiting = {
  targets: string[];
  since: string;
  wakes_by: string;
};

export type AgentRecord = {
  id: string;
  name: string;
  system_prompt: string;
  /** The agent's directory entry (see runtime/directory.ts); null until it sets one. */
  description: string | null;
  /** The catalogue key of the icon an agent chose for it (see agent-icon.ts and `GET /icons`). */
  icon: AgentIcon;
  parent_agent_id: string | null;
  active: boolean;
  /** Whether the agent is running now (in memory: false right after a restart), and what it is waiting on. */
  running: { working: boolean; waiting_on: AgentWaiting | null };
  /** The browser and terminal tasks the agent has in Nas. */
  sessions: AgentSessions;
  presence: AgentPresence;
  created_at: string;
  updated_at: string;
};

/** One message the router sent as Ankur; `POST /router` returns these in order. */
export type RoutedMessage = {
  to_agent_id: string;
  content: string;
  seq: number;
  created_at: string;
};

/** One router run in flight, from the moment `POST /router` accepts it until it finishes or fails; `GET /router` lists these. */
export type RouterRun = {
  /** The id its `router_started`, `router_finished` and `router_failed` events carry. */
  run_id: string;
  /** ISO time the run started. */
  at: string;
};


export type LogRecord = {
  id: string;
  /** Null for the router. */
  agent_id: string | null;
  event: LogEvent;
  payload: Record<string, unknown>;
  /** BRIDGE: removed once both apps read /thread (see tracked cleanup). The run the row belongs to; null for the router and rows from before run ids. */
  run_id: string | null;
  created_at: string;
};

/**
 * How a recurring reminder repeats, as stored (see runtime/reminders.ts): at set local times
 * (`times`, the box's zone) or every `every_minutes` from its first run; either only on `days`
 * when set, at most `max_runs` times when set, and never after `until` when set.
 */
export type Recurrence = {
  /** Local times of day, `HH:MM`, sorted; null for an interval. */
  times: string[] | null;
  /** Weekdays it runs on; null is every day. */
  days: Weekday[] | null;
  /** Minutes between runs, for an interval; null otherwise. */
  every_minutes: number | null;
  /** How many runs in all; null runs on. */
  max_runs: number | null;
  /** The last instant a run may fall on, ISO 8601; null or absent (rows set before it existed) runs on. */
  until?: string | null;
};

/** Why a reminder tool refused a call; logged on the tool result as `code`. */
export type ReminderErrorCode =
  | "invalid_request"
  | "invalid_when"
  | "invalid_cadence"
  | "invalid_until"
  | "missing_when"
  | "missing_note"
  | "time_passed"
  | "too_far"
  | "reminder_not_found"
  | "title_taken"
  | "duplicate";

/** The kind of a recurrence as the API names it. */
export type RecurrenceKind = "daily" | "weekly" | "interval";

/** API shape for a reminder (GET /agents/:id/reminders). */
export type ReminderRecord = {
  id: string;
  agent_id: string;
  /** The agent's handle for it, unique among its reminders; null when it gave none. */
  title: string | null;
  /** What to do when it fires, written by the agent for itself. */
  note: string;
  next_run_at: string;
  /** Null for a one-shot. */
  recurrence: {
    kind: RecurrenceKind;
    /** Local times of day, `HH:MM`, box zone; null for an interval. */
    at_local: string[] | null;
    days: Weekday[] | null;
    every_minutes: number | null;
    max_runs: number | null;
    /** ISO 8601 instant (UTC, `Z`) after which it runs no more (it ends, `active` false, when its next run would pass it); null runs on. */
    until: string | null;
  } | null;
  /** How many times it has fired. */
  runs: number;
  last_run_at: string | null;
  active: boolean;
  created_at: string;
};

export type DwarProvider = "anthropic" | "gemini";

export type DwarTextBlock = {
  type: "text";
  text: string;
  /** Opaque provider state (Gemini signs a trailing text part). Round-trip unchanged. */
  thought_signature?: string | null | undefined;
};

/** Model thinking: Anthropic thinking, or a Gemini thought summary. */
export type DwarThinkingBlock = {
  type: "thinking";
  thinking: string;
  /** Opaque provider signature. Round-trip unchanged. */
  signature?: string | null | undefined;
};

/** Anthropic thinking the provider encrypted. Round-trip unchanged. */
export type DwarRedactedThinkingBlock = {
  type: "redacted_thinking";
  data: string;
};

export type DwarToolUseBlock = {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
  /** Opaque provider state (Gemini thought signatures). Round-trip unchanged. */
  thought_signature?: string | null | undefined;
};

/** Media types Dwar accepts for an image block. */
export type DwarImageMediaType = "image/jpeg" | "image/png" | "image/webp" | "image/gif";

/** An image in a user message or a tool result; Dwar validates it (at most 10 MiB) and shrinks it to the provider's limits. */
export type DwarImageBlock = {
  type: "image";
  media_type: DwarImageMediaType;
  /** Base64 of the original bytes. */
  data: string;
};

export type DwarToolResultBlock = {
  type: "tool_result";
  tool_use_id: string;
  /** Text, or text and images (what read_file returns for an image). */
  content: string | Array<DwarTextBlock | DwarImageBlock>;
  is_error: boolean;
};

export type DwarResponseBlock =
  | DwarTextBlock
  | DwarThinkingBlock
  | DwarRedactedThinkingBlock
  | DwarToolUseBlock;

export type DwarContentBlock = DwarResponseBlock | DwarToolResultBlock | DwarImageBlock;

export type DwarMessage = {
  role: "user" | "assistant";
  content: string | DwarContentBlock[];
  /** Which provider produced an assistant turn; Dwar replays its own
   * provider's turns verbatim and translates the other's. */
  provider?: DwarProvider;
  /** Ends the prefix the agent's next run resends unchanged (see runtime/window.ts);
   * Dwar keeps a one-hour provider cache entry there. At most one per request. */
  cache_breakpoint?: boolean;
};

export type DwarTool = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
};

/** One block of a system sent as a list: `cache` ends a prefix resent unchanged (Dwar keeps a one-hour entry there; at most two per request). */
export type DwarSystemBlock = { type: "text"; text: string; cache?: boolean };

export type DwarChatRequest = {
  /** A string, or blocks when the caller marks cache breakpoints (agent steps). */
  system: string | DwarSystemBlock[];
  messages: DwarMessage[];
  tools: DwarTool[];
  /** auto lets the model think and write around tool calls; any forces a call every turn. */
  tool_choice: "auto" | "any";
};

export type DwarChatResponse = {
  provider: DwarProvider;
  content: DwarResponseBlock[];
  stop_reason: "end_turn" | "tool_use" | "max_tokens" | "error";
  usage: DwarUsage;
};

/** Token accounting Dwar returns per call; cache fields make prompt-cache hits visible in agent_logs. */
export type DwarUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
};

/** The weekdays a recurring reminder runs on. */
export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** What an agent_activity row records (see runtime/activity.ts). */
export const ACTIVITY_KINDS = ["site_read", "store", "recall_digest", "send", "reminder", "stop"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

/**
 * A message someone wrote, hath's notice to an agent (see deliver.ts), a reminder of the agent's
 * firing, or an utterance: what Ankur said to the router, which is no conversation's message.
 */
export type MessageKind = "message" | "notice" | "reminder" | "utterance";

/** A message as the routes return it: speech, with any file as a link in its content (see `messages` in db/schema.ts). */
export type MessageRecord = {
  id: string;
  seq: number;
  kind: MessageKind;
  from_agent_id: string | null;
  to_agent_id: string | null;
  content: string;
  created_at: string;
};

/** Model usage summed over `response` rows; `calls` is how many rows. */
export type WorkUsage = {
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_write: number;
  cache_read: number;
};

/** One model turn's token usage. */
export type TurnUsage = { input_tokens: number; output_tokens: number; cache_write: number; cache_read: number };

/** A tool call's outcome; `content` is cut to the server cap when `truncated`, and `chars` is the full length. */
export type ToolCallResult = { content: string; is_error: boolean; truncated: boolean; chars: number };

/** One tool call of a turn, paired with its result by `tool_use_id`; `log_id` and `result` are null until the result is logged. */
export type ToolCallRecord = {
  id: string;
  name: string;
  input: unknown;
  log_id: string | null;
  result: ToolCallResult | null;
};

/** One model turn as the work detail shows it (see docs/thread-api.md). */
export type TurnEntry = {
  ord: number;
  at: string;
  type: "turn";
  usage: TurnUsage;
  thinking: string | null;
  text: string | null;
  calls: ToolCallRecord[];
};

/**
 * A "worked for" block of an agent's thread: its work between two adjacent thread messages
 * (see docs/thread-api.md and timeline.ts).
 */
export type WorkItem = {
  type: "work";
  /** `work-<seq>` of the thread message it follows, or `work-start`; stable as the block grows. */
  id: string;
  from_at: string;
  /** Null while the agent works in it. */
  to_at: string | null;
  active_ms: number;
  /** Tool calls the turns asked for, `yield` left out. */
  tool_calls: number;
  usage: WorkUsage;
  running: boolean;
  failed: boolean;
};

/** One item of an agent's thread: a message between Ankur and the agent, or a work block. */
export type ThreadItem = { type: "message"; message: MessageRecord } | WorkItem;

/** One entry of a work block's detail: a model turn, or a message that reached the agent and is no thread message. */
export type WorkEntry = TurnEntry | { ord: number; at: string; type: "message"; message: MessageRecord };

/** BRIDGE: removed once both apps read /thread (see tracked cleanup). Where a run stands, derived and never stored (see `runOutcome` in serialize.ts). */
export type RunOutcome = "running" | "waiting" | "yielded" | "failed";

/** BRIDGE: removed once both apps read /thread (see tracked cleanup) */
export type RunUsage = WorkUsage;

/** BRIDGE: removed once both apps read /thread (see tracked cleanup). One run as `GET /agents/:id/runs` lists it and `GET /agents/:id/runs/:run_id` opens it. */
export type RunRecord = {
  id: string;
  agent_id: string;
  started_at: string;
  ended_at: string | null;
  outcome: RunOutcome;
  error: string | null;
  usage: RunUsage;
  counts: RunCounts;
  /** True when the run ended with no activity rows and the agent's oldest activity row is newer than it: the activity aged out. */
  activity_trimmed: boolean;
};

/** BRIDGE: removed once both apps read /thread (see tracked cleanup). A run's counts: its tool calls, the messages it sent, the messages it received. */
export type RunCounts = { tool_calls: number; messages_sent: number; messages_received: number };

/** BRIDGE: removed once both apps read /thread (see tracked cleanup). One entry of a run's timeline: a message the agent received or sent, or one model turn. */
export type RunEntry =
  | { ord: number; at: string; type: "message"; direction: "sent" | "received"; message: MessageRecord }
  | TurnEntry;

/** The tool that sends a message: every agent's voice, and the router's. */
export const SEND_MESSAGE = "send_message";
export const YIELD = "yield";
export const READ_FILE = "read_file";
export const FIND_FILES = "find_files";
export const RECALL_MEMORY = "recall_memory";
export const INGEST_MEMORY = "ingest_memory";
export const LIST_AGENTS = "list_agents";
export const SPAWN_AGENT = "spawn_agent";
export const GET_DEVICE = "get_device";
export const CONTROL_DEVICE = "control_device";
export const MANAGE_AGENT = "manage_agent";
export const MODIFY_AGENT_PROMPT = "modify_agent_prompt";
export const GET_AGENT = "get_agent";

/** Token counts of one model call in a helper task's log. */
export type HelperLogUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
};

/** A tool call a helper's model turn made. */
export type HelperLogCall = { id: string; name: string; input?: unknown };

/** One entry of a helper task's activity log in Nas: a steer, model turn, tool result, state change or report. */
export type HelperLogEntry = { seq: number; at: string; agent: string } & (
  | { type: "steer"; from: string; message: string; held: boolean; start: boolean }
  | { type: "turn"; ms: number; stop_reason: string; usage: HelperLogUsage; thinking: string; text: string; calls: HelperLogCall[] }
  | { type: "result"; tool_use_id: string; name: string; is_error: boolean; chars: number; head: string; ms: number }
  | { type: "state"; status: string; reason: string }
  | { type: "report"; state: string; text: string; files: string[] }
);

/** One page of a helper task's log; `next_seq` is the `after_seq` of the next page, null on the last. */
export type HelperTaskLog = { task: string; entries: HelperLogEntry[]; next_seq: number | null };
