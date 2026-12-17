/**
 * The agent's way to browsers and terminals: steering a helper task in Nas, and listing the
 * tasks there. The helper does the work and its report comes back as a message that wakes
 * the agent (see runtime/helper-reports.ts); nothing here drives a browser or shell.
 */

import { z } from "zod";
import type { HelperTask, TaskKind, TaskRequest } from "../../nas/client.js";
import { defineTool } from "../types.js";
import { recordActivity } from "../../runtime/activity.js";
import { helperSteers } from "../../db/schema.js";
import type { Db } from "../../db/client.js";
import { fail, failWithoutAgentIdentity, ok, type ToolContext } from "../shared.js";

/** parseTaskAddress is the kind and id in `task/<kind>/<id>`, or null when `address` is not one. */
export function parseTaskAddress(address: string): { kind: TaskKind; id: string } | null {
  const found = /^task\/(browser|terminal)\/([^/\s]+)$/.exec(address);
  return found === null ? null : { kind: found[1] as TaskKind, id: found[2]! };
}

/** taskId is the id inside `id`, which is either a bare id or the task's whole address; null when it names the other kind. */
function taskId(kind: TaskKind, id: string): string | null {
  const address = parseTaskAddress(id);
  if (address === null) {
    return id;
  }
  return address.kind === kind ? address.id : null;
}

const steerInput = z.object({ id: z.string().min(1).optional(), message: z.string().min(1) }).strict();

const steerBrowserInput = steerInput
  .extend({ workspace: z.string().min(1).optional(), tab: z.string().min(1).optional() })
  .strict();

const steerTerminalInput = steerInput
  .extend({ workdir: z.string().refine((path) => path.startsWith("/"), "workdir must be an absolute path").optional() })
  .strict();

const idProperty = (kind: TaskKind) => ({
  type: "string",
  description: `The id of a ${kind} task from list_${kind}s or an earlier steer_${kind}; leave out to start a new one`,
});

/** Start a browser task or steer one. */
export const steerBrowser = defineTool({
  name: "steer_browser",
  description:
    "Get work done in a real browser and carry on: it returns { id } at once, and when the helper has finished, needs something from you, failed, or was stopped, its report arrives as a message that wakes you: the answer, a line for each source it could not read, and a link to its detail file and any downloads. With no id it starts a new task on message, in a new tab in your own workspace. With an id it steers that task, waking it if asleep or stopped; its tabs, sign-ins and history are as they were. Give tab to attach the task to one of the tabs you can steer into, or workspace to open its new tab in that workspace instead. One agent steers a task: the one that started it; the newest steer governs. A task idle for a day is forgotten and its id errors, so start a new one. While Ankur has taken a task over (it shows paused) your steer is held until he hands it back. The helper signs in from the vault, clicks, fills and submits forms, downloads and uses as many tabs as it needs. Use it for anything behind a sign-in or that needs clicking, forms or several steps; web_search and web_fetch answer public pages at once. list_browsers shows your open tasks: reuse one instead of starting another.",
  input: steerBrowserInput,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["message"],
    properties: {
      id: idProperty("browser"),
      message: {
        type: "string",
        description: "The outcome, the site or repo, what to bring back, text that must go out exactly as approved, and Ankur's words when the work rests on them; or the next step, correction or answer for a task already running. The helper already knows how to sign in, that a question is read-only, the shape of its report and which time zone a site shows: never repeat those.",
      },
      workspace: { type: "string", description: "The id of a workspace to open the task's new tab in (default your own workspace)" },
      tab: { type: "string", description: "The id of a tab to attach the task to" },
    },
  },
  async handler(ctx, parsed) {
    if (ctx.callerId === null) {
      return failWithoutAgentIdentity();
    }
    return steer(ctx, "browser", parsed.id, { agent_id: ctx.callerId,
      message: parsed.message,
      ...(parsed.workspace !== undefined ? { workspace: parsed.workspace } : {}),
      ...(parsed.tab !== undefined ? { tab: parsed.tab } : {}),
    });
  },
});

/** Start a terminal task or steer one. */
export const steerTerminal = defineTool({
  name: "steer_terminal",
  description:
    "Get work done on the box (Dadi's Linux host) in a shell and carry on: it returns { id } at once, and when the helper has finished, needs something from you, failed, or was stopped, its report arrives as a message that wakes you: the answer, a line for each source it could not read, and a link to its detail file and any files it handed back. With no id it starts a new task on message, in workdir (default the dadi home). With an id it steers that task, waking it if asleep or stopped; while Ankur has taken it over (it shows paused) your steer is held until he hands it back. One agent steers a task: the one that started it; the newest steer governs. A task idle for a day is forgotten and its id errors, so start a new one. The helper runs commands, builds, tests, git and package managers, edits files and uses vault secrets without seeing them. For one file read, one edit or one search use read_file, edit_file and find_files, which answer at once. list_terminals shows your open tasks.",
  input: steerTerminalInput,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["message"],
    properties: {
      id: idProperty("terminal"),
      message: {
        type: "string",
        description: "The outcome, the repo or directory, what to bring back, text that must go out exactly as approved, and Ankur's words when the work rests on them; or the next step, correction or answer for a task already running",
      },
      workdir: { type: "string", description: "Absolute directory a new task starts in (default the dadi home)" },
    },
  },
  async handler(ctx, parsed) {
    if (ctx.callerId === null) {
      return failWithoutAgentIdentity();
    }
    return steer(ctx, "terminal", parsed.id, {
      agent_id: ctx.callerId,
      message: parsed.message,
      ...(parsed.workdir !== undefined ? { cwd: parsed.workdir } : {}),
    });
  },
});

/** steer starts a task of `kind`, or steers the one `id` names, and returns its address. */
async function steer(
  ctx: ToolContext,
  kind: TaskKind,
  id: string | undefined,
  body: TaskRequest,
) {
  let task: HelperTask;
  if (id === undefined) {
    task = await ctx.nas.startTask(kind, body);
  } else {
    const bare = taskId(kind, id);
    if (bare === null) {
      return fail(`${id} is not a ${kind} task`);
    }
    task = await ctx.nas.steerTask(kind, bare, body);
  }
  await noteSteer(ctx.db, task.task, body.agent_id, body.message);
  ctx.events.emit({ type: "sessions_changed", at: new Date().toISOString() });
  return ok({ id: task.task }, { task: task.task });
}

const listInput = z.object({ all: z.boolean().optional() }).strict();

/** minutesSince is whole minutes from the ISO time `at` to now. */
function minutesSince(at: string): number {
  return Math.max(0, Math.round((Date.now() - new Date(at).getTime()) / 60_000));
}

/** listTool is the list tool for tasks of one kind: the caller's own, or everyone's with `all`. */
function listTool(kind: TaskKind, current: string) {
  return defineTool({
    name: `list_${kind}s`,
    description: `List your ${kind} tasks: id, status (working, paused while Ankur drives it, idle, asking for something, or asleep or stopped), purpose, ${current} and minutes since it last did anything. Use it to find your own task to steer with steer_${kind} instead of starting another. all: true lists every ${kind} task on the box with its owner; a task another agent started belongs to that agent.`,
    input: listInput,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { all: { type: "boolean", description: `Every agent's ${kind} tasks, each with its owner` } },
    },
    settledResultChars: 1_500,
    async handler(ctx, parsed) {
      const all = parsed.all === true;
      const tasks = (await ctx.nas.listTasks()).filter((task) => task.kind === kind && (all || task.owner === ctx.callerId));
      return ok({
        [`${kind}s`]: tasks.map((task) => ({
          id: task.task,
          status: task.status,
          ...(all ? { owner: task.owner } : {}),
          purpose: task.purpose,
          current: task.state,
          idle_minutes: minutesSince(task.last_activity),
        })),
      });
    },
  });
}

/** List browser tasks. */
export const listBrowsers = listTool("browser", "the page it is on");

/** List terminal tasks. */
export const listTerminals = listTool("terminal", "the directory and files it has touched");

const stopTaskInput = z.object({ id: z.string().min(1) }).strict();

/** Halt one helper task. */
export const stopTask = defineTool({
  name: "stop_task",
  description:
    "Stop one browser or terminal task: its helper ends where it is and, for a browser, its tabs are closed, for a terminal, its shell. A later steer to the same id revives it with its history. Use it for a stop or an objection from whoever asked for the work, or to end your own task, then say what is halted. Stop only tasks you started.",
  input: stopTaskInput,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["id"],
    properties: { id: { type: "string", description: "The task's id, such as task/browser/3" } },
  },
  async handler(ctx, parsed) {
    if (ctx.callerId === null) {
      return failWithoutAgentIdentity();
    }
    const address = parseTaskAddress(parsed.id);
    if (address === null) {
      return fail(`${parsed.id} is not a task id; they look like task/browser/3`);
    }
    const task = await ctx.nas.haltTask(address.kind, address.id);
    await recordActivity(ctx.db, { agentId: ctx.callerId, kind: "stop", subject: task.task, digest: "stopped" });
    ctx.events.emit({ type: "sessions_changed", at: new Date().toISOString() });
    return ok({ stopped: task.task, status: task.status });
  },
});

/** noteSteer records that `agentId` steered `task` last, with what it said: a stop of the agent halts the task, and its pending items include it while it works. */
async function noteSteer(db: Db, task: string, agentId: string, message: string): Promise<void> {
  await db
    .insert(helperSteers)
    .values({ task, agentId, message })
    .onConflictDoUpdate({ target: helperSteers.task, set: { agentId, message, steeredAt: new Date() } });
}
