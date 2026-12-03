/**
 * Presence: what an agent is doing, derived by Hath with no model call from facts it holds, so
 * Thaali and Khisso show the same thing without re-deriving it (contract:
 * planner-ui-2026-11-15/agent-presence-contract.md). State ranks as both clients' agent sheets do
 * (Thaali `briefOf`, Khisso `AgentBrief.of`): working, waiting, idle. The activity of a
 * working agent is the step in flight, kept in memory by {@link PresenceTracker}: `Thinking` while
 * its model call is out, else the sentence {@link TOOL_ACTIVITY} renders from the running tool's
 * own arguments; a waiting agent's names what it waits on.
 */

import type { HelperTask } from "../nas/client.js";
import type { AgentPresence, DwarToolUseBlock, PresenceTarget } from "../types/domain.js";

/** The most characters of one interpolated argument an activity sentence shows. */
export const ACTIVITY_VALUE_CHARS = 60;

/** The activity of a working agent whose model call is out. */
export const THINKING = "Thinking";

type Input = Record<string, unknown>;

/** One argument as one clipped line, or undefined when it is not a non-empty string. */
function arg(input: Input, key: string): string | undefined {
  const value = input[key];
  if (typeof value !== "string") {
    return undefined;
  }
  const line = value.replace(/\s+/g, " ").trim();
  if (line === "") {
    return undefined;
  }
  return line.length > ACTIVITY_VALUE_CHARS ? `${line.slice(0, ACTIVITY_VALUE_CHARS - 1)}…` : line;
}

/** The last segment of a path or `box://` link, percent-decoded where it is encoded. */
function fileName(input: Input): string {
  const path = typeof input.path === "string" ? input.path : "";
  const last = path.replace(/\/+$/, "").split("/").at(-1) ?? "";
  let name = last;
  try {
    name = decodeURIComponent(last);
  } catch {
    name = last;
  }
  return arg({ name }, "name") ?? "a file";
}

/** The host of a URL without `www.`, or null when it is not one. */
export function hostOf(url: string | undefined): string | null {
  if (url === undefined || url === "") {
    return null;
  }
  try {
    const host = new URL(url).hostname;
    return host === "" ? null : host.replace(/^www\./, "");
  } catch {
    return null;
  }
}

/**
 * TOOL_ACTIVITY is the sentence each tool an agent holds is shown as while it runs, rendered from
 * the call's own arguments. A test holds it to the agent's whole tool set (tool-set.ts agentTools).
 */
export const TOOL_ACTIVITY: Record<string, (input: Input) => string> = {
  read_file: (input) => `Reading ${fileName(input)}`,
  find_files: (input) =>
    arg(input, "text") !== undefined ? `Searching files for “${arg(input, "text")}”` : `Looking for ${arg(input, "name") ?? "files"}`,
  write_file: (input) => `Writing ${fileName(input)}`,
  edit_file: (input) => `Editing ${fileName(input)}`,
  web_search: (input) => (arg(input, "query") !== undefined ? `Searching the web for “${arg(input, "query")}”` : "Searching the web"),
  web_fetch: (input) => {
    const urls = Array.isArray(input.urls) ? input.urls.filter((url): url is string => typeof url === "string") : [];
    const host = hostOf(urls[0]);
    if (host === null) {
      return "Reading a web page";
    }
    return urls.length > 1 ? `Reading ${host} and ${urls.length - 1} more` : `Reading ${host}`;
  },
  steer_browser: (input) => (input.id === undefined ? "Starting a browser helper" : "Steering a browser helper"),
  steer_terminal: (input) => (input.id === undefined ? "Starting a terminal helper" : "Steering a terminal helper"),
  stop_task: () => "Stopping a helper",
  list_browsers: () => "Checking browser helpers",
  list_terminals: () => "Checking terminal helpers",
  recall_memory: () => "Searching memory",
  ingest_memory: () => "Saving to memory",
  send_message: (input) => {
    const to = arg(input, "to");
    return to === "ankur" ? "Messaging Ankur" : to === undefined ? "Replying" : `Messaging ${to}`;
  },
  list_agents: () => "Reading the agent directory",
  get_agent: (input) => `Reading ${arg(input, "agent_id") ?? "an agent"}`,
  get_logs: (input) => (arg(input, "agent_id") !== undefined ? `Reading ${arg(input, "agent_id")}'s activity` : "Reading its activity"),
  get_messages: () => "Reading messages",
  my_activity: () => "Checking its activity",
  spawn_agent: (input) => `Creating ${arg(input, "id") ?? "an agent"}`,
  manage_agent: (input) => `${input.retired === false ? "Reactivating" : "Retiring"} ${arg(input, "agent_id") ?? "an agent"}`,
  modify_agent_prompt: (input) => `Updating ${arg(input, "agent_id") ?? "an agent"}`,
  set_reminder: (input) => (arg(input, "title") !== undefined ? `Setting reminder “${arg(input, "title")}”` : "Setting a reminder"),
  list_reminders: () => "Checking reminders",
  cancel_reminder: (input) => (arg(input, "title") !== undefined ? `Cancelling reminder “${arg(input, "title")}”` : "Cancelling a reminder"),
  get_device: () => "Checking the house",
  control_device: () => "Controlling the house",
  yield: () => "Wrapping up",
};

/** toolActivity is the sentence a running call is shown as; null for a tool name the model made up. */
export function toolActivity(call: Pick<DwarToolUseBlock, "name" | "input">): string | null {
  const render = TOOL_ACTIVITY[call.name];
  const input = typeof call.input === "object" && call.input !== null ? (call.input as Input) : {};
  return render === undefined ? null : render(input);
}

/** `a`, `a and b`, `a, b and c`. */
function joinWords(words: string[]): string {
  return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** waitTargets is a watch's targets with what Nas says of each helper task in `tasks` now. */
export function waitTargets(targets: string[], tasks: HelperTask[]): PresenceTarget[] {
  return targets.map((target) => {
    const [prefix, kind] = target.split("/");
    if (prefix !== "task" || (kind !== "browser" && kind !== "terminal")) {
      return { kind: "agent", agent_id: target };
    }
    const task = tasks.find((candidate) => candidate.task === target);
    return { kind: "helper", task: target, helper: kind, status: task?.status ?? null, host: hostOf(task?.active_url) };
  });
}

/** waitingActivity is `Waiting on …` in words: a helper by its kind and host, an agent by its id. */
export function waitingActivity(targets: PresenceTarget[]): string | null {
  if (targets.length === 0) {
    return null;
  }
  const words = targets.map((target) =>
    target.kind === "agent" ? target.agent_id : `a ${target.helper} helper${target.host === null ? "" : ` (${target.host})`}`,
  );
  return `Waiting on ${joinWords(words)}`;
}

/** What {@link presenceOf} reads: the live facts about one agent. */
export type PresenceFacts = {
  /** Whether it has work in progress (`running.working`). */
  working: boolean;
  /** What the tracker knows of its work in progress. */
  work: WorkPresence | undefined;
  /** Its watch row, when it has one. */
  watch: { targets: string[]; since: Date } | undefined;
  /** Nas's tasks now; only the ones the watch names are read. */
  tasks: HelperTask[];
};

/** presenceOf is an agent's presence from its facts (see the module doc for the rules). */
export function presenceOf(facts: PresenceFacts): AgentPresence {
  if (facts.working) {
    return { state: "working", activity: facts.work?.activity ?? null, waiting_on: [], since: facts.work?.since.toISOString() ?? null };
  }
  if (facts.watch !== undefined) {
    const waiting = waitTargets(facts.watch.targets, facts.tasks);
    return { state: "waiting", activity: waitingActivity(waiting), waiting_on: waiting, since: facts.watch.since.toISOString() };
  }
  return { state: "idle", activity: null, waiting_on: [], since: null };
}

/** What the tracker holds of one agent's work in progress. */
export type WorkPresence = { since: Date; activity: string | null };

/**
 * PresenceTracker holds, in memory, each working agent's step in flight: when its work began
 * and the activity of what it does now. It dies with the process, as the work does.
 */
export class PresenceTracker {
  private readonly works = new Map<string, WorkPresence>();

  /** workStarted records that `agentId`'s work began, with nothing in flight yet. */
  workStarted(agentId: string, at = new Date()): void {
    this.works.set(agentId, { since: at, activity: null });
  }

  /** workEnded forgets the agent's work. */
  workEnded(agentId: string): void {
    this.works.delete(agentId);
  }

  /** setActivity records what the work does now; false when it has none or nothing changed. */
  setActivity(agentId: string, activity: string | null): boolean {
    const current = this.works.get(agentId);
    if (current === undefined || current.activity === activity) {
      return false;
    }
    current.activity = activity;
    return true;
  }

  /** work is what is known of the agent's work in progress. */
  work(agentId: string): WorkPresence | undefined {
    return this.works.get(agentId);
  }
}
