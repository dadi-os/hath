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
import { HathError } from "../../errors.js";
import { fail, failWithoutAgentIdentity, ok, type ToolContext, type ToolExecResult } from "../shared.js";

/** The kinds of task address. */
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
    "Get work done in a real browser and carry on. With a message it returns { tab } at once; the helper works the job on one tab and its result arrives later as a message that wakes you: a short answer (about 600 characters) to exactly what you asked, a line for each source it could not read, and a link to a detail file and any downloads. Without tab, a new task starts in a new tab in your own workspace. With tab (the handle a steer returned or this tool listed, or a `tab://` link) you steer that tab's task: one task per tab, and it keeps its id for as long as the tab lives, with its page, sign-ins and history. A steer to a helper that is still working queues and joins its work before its next step; the newest steer governs. A tab closes one hour after you, the helper or Ankur last used it (his opening it counts) and takes its page with it; nobody else closes it, so leave it open when the work is done. Its task then sleeps, and a steer with that tab wakes it in a new tab with its history; a tab that is gone and held by no task fails the call (`tab_gone`), so steer again without tab; a tab that is not yours (another agent's, or a popup) is refused. Ankur or you (stop_task) can interrupt a working task, which ends its run with an `interrupted` report and leaves the tab open. The helper can ask: when it needs something only you can give (a texted code, a choice) its report says so and it waits, and you steer the same tab with the answer; a failure comes back as its result too. A tab is linked as `[title](tab://<tab>)`; the tab handles this tool returns and lists are link ids. It signs in from the vault, clicks, fills and submits forms, downloads and uploads. Use it for anything behind a sign-in or that needs clicking, forms or several steps; web_search and web_fetch answer public pages at once. Called with no message it returns your open tabs: tab, domain, title, minutes since last use and whether a helper is working it.",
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
    try {
      const started = await ctx.nas.steerBrowser({
        agent_id: ctx.callerId,
        message: parsed.message,
        ...(parsed.tab !== undefined ? { tab: tabId(parsed.tab) } : {}),
      });
      await noteSteer(ctx.db, started.task, ctx.callerId, parsed.message);
      ctx.events.emit({ type: "sessions_changed", at: new Date().toISOString() });
      return ok({ tab: started.tab }, { task: started.task });
    } catch (err) {
      return refusal(err);
    }
  },
});

/** Start a terminal task or steer one. */
export const steerTerminal = defineTool({
  name: "steer_terminal",
  description:
    "Get work done on the box (Dadi's Linux host) in a shell and carry on: it returns { id } at once, and when the helper has finished, needs something from you, or failed, its report arrives as a message that wakes you: the answer (about 600 characters at most), a line for each source it could not read, and a link to its detail file and any files it handed back. With no id it starts a new task on message, in workdir (default the dadi home). With an id it steers that task, waking it if asleep with its history; a steer to a task that is working queues and joins its work before its next step, and the newest steer governs. The helper can ask: when it needs something only you can give, its report says so and it waits for your next steer. Ankur or you (stop_task) can interrupt a working task: its running command is cancelled, its loop ends, its shell stays open, and you get a report that it was interrupted. Only the agent that started a task steers it; another agent's is refused (`not_your_task`). Its shell closes an hour after the last action on it (a steer or a helper step), the task sleeps, and a steer opens a new shell in the same directory; a task idle for a day is forgotten and its id errors, so start a new one. The helper runs commands, builds, tests, git and package managers, edits files and uses vault secrets without seeing them. For one file read, one edit or one search use read_file, edit_file and find_files, which answer at once. list_terminals shows your open tasks.",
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
  try {
    if (id === undefined) {
      task = await ctx.nas.startTask("terminal", body);
    } else {
      const bare = taskId(id);
      if (bare === null) {
        return fail(`${id} is not a terminal task`);
      }
      task = await ctx.nas.steerTask("terminal", bare, body);
    }
  } catch (err) {
    return refusal(err);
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
    "List your terminal tasks: id, status (working, idle, asking for something, or asleep), tab (the link id of its open shell, linked as `[title](tab://<tab>)`; absent when the shell is not open now because the task is asleep, so it cannot be linked), purpose, the directory and files it has touched and minutes since it last did anything. Use it to find your own task to steer with steer_terminal instead of starting another. all: true lists every terminal task on the box with its owner; a task another agent started belongs to that agent.",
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

/** Interrupt one helper task. */
export const stopTask = defineTool({
  name: "stop_task",
  description:
    "Stop one of your helper tasks, terminal or browser: its helper ends where it is (a running command is cancelled), its shell or tab stays open, and its id and history stay, so a later steer picks the work up again. Use it for a stop or an objection from whoever asked for the work, or to end your own task, then say what is stopped. Stop only tasks you started; a task that is not working has nothing to stop and the call says so.",
  input: stopTaskInput,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["id"],
    properties: { id: { type: "string", description: "The task's id, such as task/terminal/3 or task/browser/2" } },
  },
  async handler(ctx, parsed) {
    if (ctx.callerId === null) {
      return failWithoutAgentIdentity();
    }
    if (parseTaskAddress(parsed.id) === null) {
      return fail(`${parsed.id} is not a task id; they look like task/terminal/3 or task/browser/2`);
    }
    try {
      const task = await ctx.nas.interruptTask(parsed.id);
      await recordActivity(ctx.db, { agentId: ctx.callerId, kind: "stop", subject: task.task, digest: "stopped" });
      ctx.events.emit({ type: "sessions_changed", at: new Date().toISOString() });
      return ok({ stopped: task.task, status: task.status });
    } catch (err) {
      return refusal(err);
    }
  },
});

const REFUSALS: Record<string, string> = {
  not_your_task: "That task belongs to another agent; only the agent that started a task steers it. Start your own.",
  not_your_tab: "That tab is not one of yours (another agent's, Ankur's, or a popup). Steer without tab to open your own.",
  tab_gone: "That tab is gone and no task holds it. Steer again without tab to start in a new tab.",
  web_unavailable: "The browser did not start on the box. Try again later; nothing was started.",
};

/** refusal is the tool error for a Nas refusal the agent can act on; any other error is not the tool's to explain, so it is thrown on. */
function refusal(err: unknown): ToolExecResult {
  if (err instanceof HathError && REFUSALS[err.type] !== undefined) {
    return fail(`${err.type}: ${REFUSALS[err.type]}`);
  }
  throw err;
}

/** noteSteer records that `agentId` steered `task` last, with what it said: a stop of the agent interrupts the task, and its pending items include it while it works. */
async function noteSteer(db: Db, task: string, agentId: string, message: string): Promise<void> {
  await db
    .insert(helperSteers)
    .values({ task, agentId, message })
    .onConflictDoUpdate({ target: helperSteers.task, set: { agentId, message, steeredAt: new Date() } });
}
