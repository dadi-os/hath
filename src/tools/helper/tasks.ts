/**
 * The agent's way to browsers and terminals: steering a helper in Nas, and listing the
 * terminal tasks there. The helper does the work and its report comes back as a message that
 * wakes the agent (see runtime/helper-reports.ts); nothing here drives a browser or shell.
 */

import { z } from "zod";
import type { HelperTask, TaskRequest } from "../../nas/client.js";
import { defineTool } from "../types.js";
import { recordActivity } from "../../runtime/activity.js";
import { helperSteers } from "../../db/schema.js";
import type { Db } from "../../db/client.js";
import { tabId } from "../../runtime/file-link.js";
import { fail, failWithoutAgentIdentity, ok, type ToolContext } from "../shared.js";

/** The kinds of task address: the agent-facing tools list and stop terminals only; a browser run has no stop. */
type TaskKind = "browser" | "terminal";

/** parseTaskAddress is the kind and id in `task/<kind>/<id>`, or null when `address` is not one. */
export function parseTaskAddress(address: string): { kind: TaskKind; id: string } | null {
  const found = /^task\/(browser|terminal)\/([^/\s]+)$/.exec(address);
  return found === null ? null : { kind: found[1] as TaskKind, id: found[2]! };
}

/** taskId is the id inside `id`, which is either a bare id or the terminal task's whole address; null when it names a browser run. */
function taskId(id: string): string | null {
  const address = parseTaskAddress(id);
  if (address === null) {
    return id;
  }
  return address.kind === "terminal" ? address.id : null;
}

const steerBrowserInput = z.object({ message: z.string().min(1).optional(), tab: z.string().min(1).optional() }).strict();

const steerInput = z.object({ id: z.string().min(1).optional(), message: z.string().min(1) }).strict();

const steerTerminalInput = steerInput
  .extend({ workdir: z.string().refine((path) => path.startsWith("/"), "workdir must be an absolute path").optional() })
  .strict();

const idProperty = {
  type: "string",
  description: "The id of a terminal task from list_terminals or an earlier steer_terminal; leave out to start a new one",
};

/** Steer the browser helper on a tab, or list the agent's open tabs. */
export const steerBrowser = defineTool({
  name: "steer_browser",
  description:
    "Get work done in a real browser and carry on. With a message it returns { tab } at once; the helper works that one job on one tab and its result arrives later as a message that wakes you: a short answer (about 600 characters) to exactly what you asked, a line for each source it could not read, and a link to a detail file and any downloads. Without tab, the job runs in a new tab in your own workspace. With tab (the handle a steer returned or this tool listed, or a `tab://` link you were given) it continues on that tab, which still holds its page and sign-ins and remembers only its last result, a short action log and the page as it is now. A tab closes one hour after you, the helper or Ankur last used it (his opening it counts) and takes its page with it; nobody else closes it, so leave it open when the work is done. If the tab is gone the call fails and you steer again without tab; a tab that is not yours (another agent's, or a popup) is refused. A helper still working a tab refuses a second steer to it (`tab_working`); Ankur can interrupt a working run, which ends it with an `interrupted` report and leaves the tab open. The helper cannot wait for you: when it needs something only you can give (a texted code, a choice) or fails, that comes back as its result, and you steer the same tab again with the answer. A tab is linked as `[title](tab://<tab>)`; the tab handles this tool returns and lists are link ids. It signs in from the vault, clicks, fills and submits forms, downloads and uploads. Use it for anything behind a sign-in or that needs clicking, forms or several steps; web_search and web_fetch answer public pages at once. Called with no message it returns your open tabs: tab, domain, title, minutes since last use and whether a helper is working it.",
  input: steerBrowserInput,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      message: {
        type: "string",
        description: "The outcome, the site, what to bring back, text that must go out exactly as approved, and Ankur's words when the work rests on them; or, with tab, the next step, correction or answer. The helper already knows how to sign in, that a question is read-only, the shape of its result and which time zone a site shows: never repeat those. Leave out to list your open tabs.",
      },
      tab: { type: "string", description: "The handle (or `tab://` link) of one of your open tabs, to continue the work on it; leave out to open a new tab" },
    },
  },
  async handler(ctx, parsed) {
    if (ctx.callerId === null) {
      return failWithoutAgentIdentity();
    }
    if (parsed.message === undefined) {
      if (parsed.tab !== undefined) {
        return fail("tab needs a message; leave out both to list your open tabs");
      }
      const tabs = await ctx.nas.listBrowserTabs(ctx.callerId);
      return ok({
        tabs: tabs.map((tab) => ({
          tab: tab.tab,
          domain: tab.domain,
          title: tab.title,
          minutes_since_use: tab.minutes_since_use,
          working: tab.working,
        })),
      });
    }
    const started = await ctx.nas.steerBrowser({
      agent_id: ctx.callerId,
      message: parsed.message,
      ...(parsed.tab !== undefined ? { tab: tabId(parsed.tab) } : {}),
    });
    await noteSteer(ctx.db, started.task, ctx.callerId, parsed.message);
    ctx.events.emit({ type: "sessions_changed", at: new Date().toISOString() });
    return ok({ tab: started.tab }, { task: started.task });
  },
});

/** Start a terminal task or steer one. */
export const steerTerminal = defineTool({
  name: "steer_terminal",
  description:
    "Get work done on the box (Dadi's Linux host) in a shell and carry on: it returns { id } at once, and when the helper has finished, needs something from you, failed, or was stopped, its report arrives as a message that wakes you: the answer, a line for each source it could not read, and a link to its detail file and any files it handed back. With no id it starts a new task on message, in workdir (default the dadi home). With an id it steers that task, waking it if asleep or stopped; a steer to a task that is working joins its work before its next step. Ankur can interrupt a working task: its running command is cancelled, its loop ends, its shell stays open, and you get a report that it was interrupted. One agent steers a task: the one that started it; the newest steer governs. Its shell closes an hour after the last action on it (a steer or a helper step) and a steer opens a new one in the same directory; a task idle for a day is forgotten and its id errors, so start a new one. The helper runs commands, builds, tests, git and package managers, edits files and uses vault secrets without seeing them. For one file read, one edit or one search use read_file, edit_file and find_files, which answer at once. list_terminals shows your open tasks.",
  input: steerTerminalInput,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["message"],
    properties: {
      id: idProperty,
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
    return steerTerminalTask(ctx, parsed.id, {
      agent_id: ctx.callerId,
      message: parsed.message,
      ...(parsed.workdir !== undefined ? { cwd: parsed.workdir } : {}),
    });
  },
});

/** steerTerminalTask starts a terminal task, or steers the one `id` names, and returns its address. */
async function steerTerminalTask(ctx: ToolContext, id: string | undefined, body: TaskRequest) {
  let task: HelperTask;
  if (id === undefined) {
    task = await ctx.nas.startTask("terminal", body);
  } else {
    const bare = taskId(id);
    if (bare === null) {
      return fail(`${id} is not a terminal task`);
    }
    task = await ctx.nas.steerTask("terminal", bare, body);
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

/** List terminal tasks: the caller's own, or everyone's with `all`. */
export const listTerminals = defineTool({
  name: "list_terminals",
  description:
    "List your terminal tasks: id, status (working, idle, asking for something, or asleep or stopped), tab (the link id of its open shell, linked as `[title](tab://<tab>)`; absent when the shell is not open now because the task is asleep, so it cannot be linked), purpose, the directory and files it has touched and minutes since it last did anything. Use it to find your own task to steer with steer_terminal instead of starting another. all: true lists every terminal task on the box with its owner; a task another agent started belongs to that agent.",
  input: listInput,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: { all: { type: "boolean", description: "Every agent's terminal tasks, each with its owner" } },
  },
  settledResultChars: 1_500,
  async handler(ctx, parsed) {
    const all = parsed.all === true;
    const tasks = (await ctx.nas.listTasks()).filter((task) => task.kind === "terminal" && (all || task.owner === ctx.callerId));
    return ok({
      terminals: tasks.map((task) => ({
        id: task.task,
        status: task.status,
        ...(task.tab === undefined ? {} : { tab: task.tab }),
        ...(all ? { owner: task.owner } : {}),
        purpose: task.purpose,
        current: task.state,
        idle_minutes: minutesSince(task.last_activity),
      })),
    });
  },
});

const stopTaskInput = z.object({ id: z.string().min(1) }).strict();

/** Halt one helper task. */
export const stopTask = defineTool({
  name: "stop_task",
  description:
    "Stop one terminal task: its helper ends where it is and its shell is closed. A later steer to the same id revives it with its history. Browser helpers have no stop: a run ends by itself with its result, or when Ankur interrupts it. Use it for a stop or an objection from whoever asked for the work, or to end your own task, then say what is halted. Stop only tasks you started.",
  input: stopTaskInput,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["id"],
    properties: { id: { type: "string", description: "The terminal task's id, such as task/terminal/3" } },
  },
  async handler(ctx, parsed) {
    if (ctx.callerId === null) {
      return failWithoutAgentIdentity();
    }
    const address = parseTaskAddress(parsed.id);
    if (address === null || address.kind !== "terminal") {
      return fail(`${parsed.id} is not a terminal task id; they look like task/terminal/3`);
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
