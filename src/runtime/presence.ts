/**
 * Presence: what an agent is doing, derived by Hath with no model call from facts it holds, so
 * Thaali and Khisso show the same thing without re-deriving it (contract:
 * planner-ui-2026-11-15/agent-presence-contract.md). State ranks as both clients' agent sheets do
 * (Thaali `briefOf`, Khisso `AgentBrief.of`): working, stopped, waiting, idle. The activity of a
 * working agent is the step in flight, kept in memory by {@link PresenceTracker}: `Thinking` while
 * its model call is out, else the sentence {@link TOOL_ACTIVITY} renders from the running tool's
 * own arguments; a waiting agent's names what it waits on.
 */

import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { messages } from "../db/schema.js";
import type { HelperTask } from "../nas/client.js";
import type { AgentPresence, DwarToolUseBlock, JobLedger, PresenceStanding, PresenceTarget } from "../types/domain.js";

/** The most characters of one interpolated argument an activity sentence shows. */
export const ACTIVITY_VALUE_CHARS = 60;

/** The most characters of a standing message `presence` carries. */
export const STANDING_CHARS = 400;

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
    return to === "ankur" ? "Messaging Ankur" : to === "requester" || to === undefined ? "Replying" : `Messaging ${to}`;
  },
  list_agents: () => "Reading the agent directory",
  get_agent: (input) => `Reading ${arg(input, "agent_id") ?? "an agent"}`,
  get_logs: (input) => (arg(input, "agent_id") !== undefined ? `Reading ${arg(input, "agent_id")}'s activity` : "Reading its activity"),
  get_messages: () => "Reading messages",
  my_activity: () => "Checking its activity",
  spawn_agent: (input) => `Creating ${arg(input, "id") ?? "an agent"}`,
  manage_agent: (input) => `${input.retired === false ? "Reactivating" : "Retiring"} ${arg(input, "agent_id") ?? "an agent"}`,
  modify_agent_prompt: (input) => `Updating ${arg(input, "agent_id") ?? "an agent"}`,
  remind_me: (input) => {
    const title = arg(input, "title");
    switch (input.action) {
      case "list":
        return "Checking reminders";
      case "cancel":
        return title !== undefined ? `Cancelling reminder “${title}”` : "Cancelling a reminder";
      default:
        return title !== undefined ? `Setting reminder “${title}”` : "Setting a reminder";
    }
  },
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
  /** Whether its run holds the lock (`running.working`). */
  working: boolean;
  /** What the tracker knows of its run in flight. */
  run: RunPresence | undefined;
  /** The ledger of the job its current wake is on (`running.job`). */
  job: JobLedger | null;
  /** Its watch row, when it has one. */
  watch: { targets: string[]; since: Date } | undefined;
  /** Nas's tasks now; only the ones the watch names are read. */
  tasks: HelperTask[];
  standing: PresenceStanding | null;
};

/** presenceOf is an agent's presence from its facts (see the module doc for the rules). */
export function presenceOf(facts: PresenceFacts): AgentPresence {
  const { standing } = facts;
  if (facts.working) {
    return { state: "working", activity: facts.run?.activity ?? null, waiting_on: [], standing, since: facts.run?.since.toISOString() ?? null };
  }
  if (facts.job?.stopped != null) {
    return { state: "stopped", activity: null, waiting_on: [], standing, since: facts.job.stopped.at };
  }
  if (facts.watch !== undefined) {
    const waiting = waitTargets(facts.watch.targets, facts.tasks);
    return { state: "waiting", activity: waitingActivity(waiting), waiting_on: waiting, standing, since: facts.watch.since.toISOString() };
  }
  return { state: "idle", activity: null, waiting_on: [], standing, since: null };
}

/** What the tracker holds of one agent's run in flight. */
export type RunPresence = { since: Date; activity: string | null };

/**
 * PresenceTracker holds, in memory, each running agent's step in flight: when its run took the lock
 * and the activity of what it does now. It dies with the process, as the runs do.
 */
export class PresenceTracker {
  private readonly runs = new Map<string, RunPresence>();

  /** runStarted records that `agentId`'s run took the lock, with nothing in flight yet. */
  runStarted(agentId: string, at = new Date()): void {
    this.runs.set(agentId, { since: at, activity: null });
  }

  /** runEnded forgets the agent's run. */
  runEnded(agentId: string): void {
    this.runs.delete(agentId);
  }

  /** setActivity records what the run does now; false when it has no run or nothing changed. */
  setActivity(agentId: string, activity: string | null): boolean {
    const run = this.runs.get(agentId);
    if (run === undefined || run.activity === activity) {
      return false;
    }
    run.activity = activity;
    return true;
  }

  /** run is what is known of the agent's run in flight. */
  run(agentId: string): RunPresence | undefined {
    return this.runs.get(agentId);
  }
}

/**
 * standingsOf reads what each agent's newest message in Ankur's thread leaves open (every agent's,
 * or only `agentId`'s): the newest `message` from Ankur to it or from it to Ankur (notices and
 * utterances are not chat); a standing when that message is the agent's and says `needs_input` or
 * `blocked`. Agents with none are absent from the map.
 */
export async function standingsOf(db: Db, agentId: string | null): Promise<Map<string, PresenceStanding>> {
  const party = sql`coalesce(${messages.fromAgentId}, ${messages.toAgentId})`;
  const rows = await db.execute<{ party: string; from_agent_id: string | null; status: string | null; seq: number | string; content: string; created_at: string | Date }>(sql`
    select distinct on (${party}) ${party} as party, ${messages.fromAgentId} as from_agent_id, ${messages.status} as status,
      ${messages.seq} as seq, ${messages.content} as content, ${messages.createdAt} as created_at
    from ${messages}
    where ${messages.kind} = 'message'
      and ((${messages.fromAgentId} is null and ${messages.toAgentId} is not null) or (${messages.fromAgentId} is not null and ${messages.toAgentId} is null))
      ${agentId === null ? sql`` : sql`and ${party} = ${agentId}`}
    order by ${party}, ${messages.seq} desc
  `);
  const standings = new Map<string, PresenceStanding>();
  for (const row of rows) {
    if (row.from_agent_id !== null && (row.status === "needs_input" || row.status === "blocked")) {
      const content = row.content.length > STANDING_CHARS ? `${row.content.slice(0, STANDING_CHARS - 1)}…` : row.content;
      standings.set(row.party, { status: row.status, seq: Number(row.seq), content, at: new Date(row.created_at).toISOString() });
    }
  }
  return standings;
}
