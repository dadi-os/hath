/** Agent list/detail/log routes. */

import { and, desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { listHumanMessages, markThreadRead } from "../db/messages.js";
import { listRuns, loadRunEntries, loadRunRecords, requireRun } from "../db/runs.js";
import { loadThreadPage, loadWorkPage } from "../db/timeline.js";
import { agentLogs, agents, watches } from "../db/schema.js";
import type { AgentRow, WatchRow } from "../db/schema.js";
import type { HelperTask } from "../nas/client.js";
import { requireAgent } from "../runtime/tools.js";
import { HathError } from "../errors.js";
import { AGENT_ICON_CATALOGUE_VERSION, AGENT_ICONS } from "../agent-icon.js";
import { toAgentRecord, toLogRecord } from "../serialize.js";
import type { Db } from "../db/client.js";
import { toAgentSession } from "../runtime/sessions.js";
import { presenceOf } from "../runtime/presence.js";
import type { AgentRecord } from "../types/domain.js";
import {
  agentMessagesQuery,
  idParam,
  logParam,
  logsQuery,
  parse,
  parseCursor,
  sessionLogQuery,
  sessionParam,
  threadReadBody,
  runParam,
  runsQuery,
  threadQuery,
  workParam,
  workQuery,
} from "./schemas.js";

/** What a response shows beyond the stored rows: Nas's tasks and every agent's watch. */
type Live = { db: Db; tasks: HelperTask[]; watches: Map<string, WatchRow> };

async function loadLive(app: FastifyInstance): Promise<Live> {
  const [tasks, watchRows] = await Promise.all([app.runtime.sessions.snapshot(), app.db.select().from(watches)]);
  return { db: app.db, tasks, watches: new Map(watchRows.map((row) => [row.agentId, row])) };
}

/** Attach whether the agent is running, what it waits on, the agent's Nas tasks, and its presence (see runtime/presence.ts) for API responses. */
function withLive(row: AgentRow, runtime: FastifyInstance["runtime"], live: Live): AgentRecord {
  const watch = live.watches.get(row.id);
  const working = runtime.runOf(row.id) !== null;
  return {
    ...toAgentRecord(row),
    running: {
      working,
      waiting_on:
        watch === undefined
          ? null
          : { targets: watch.targets, since: watch.since.toISOString(), wakes_by: watch.dueAt.toISOString() },
    },
    sessions: runtime.sessions.forAgent(live.tasks, row.id),
    presence: presenceOf({
      working,
      run: runtime.presence.run(row.id),
      watch,
      tasks: live.tasks,
    }),
  };
}

async function agentDetail(app: FastifyInstance, agentRow: AgentRow) {
  const live = await loadLive(app);
  const childRows = await app.db
    .select()
    .from(agents)
    .where(eq(agents.parentAgentId, agentRow.id));
  return {
    ...withLive(agentRow, app.runtime, live),
    children: childRows.map((row) => withLive(row, app.runtime, live)),
  };
}

/** Register agent list/detail/log routes and the icon catalogue. */
export async function registerAgents(app: FastifyInstance): Promise<void> {
  app.get("/icons", async () => ({ version: AGENT_ICON_CATALOGUE_VERSION, icons: AGENT_ICONS }));

  app.get("/agents", async () => {
    const rows = await app.db.select().from(agents);
    const live = await loadLive(app);
    return {
      agents: rows.map((row) => withLive(row, app.runtime, live)),
    };
  });

  app.get("/agents/:id", async (request) => {
    const { id } = parse(idParam, request.params);
    const agentRow = await requireAgent(app.db, id);
    return agentDetail(app, agentRow);
  });

  app.get("/agents/:id/messages", async (request) => {
    const { id } = parse(idParam, request.params);
    await requireAgent(app.db, id);
    const query = parse(agentMessagesQuery, request.query);
    const messages = await listHumanMessages(app.db, id, {
      ...(query.since_seq !== undefined ? { sinceSeq: query.since_seq } : {}),
      limit: query.limit,
    });
    return { messages };
  });

  app.post("/agents/:id/read", async (request) => {
    const { id } = parse(idParam, request.params);
    await requireAgent(app.db, id);
    const { seq } = parse(threadReadBody, request.body);
    const mark = await markThreadRead(app.db, id, seq);
    app.runtime.events.emit({
      type: "thread_read",
      agent_id: id,
      read_seq: mark.read_seq,
      unread: mark.unread,
      at: new Date().toISOString(),
    });
    return { agent_id: id, ...mark };
  });

  app.get("/agents/:id/logs", async (request) => {
    const { id } = parse(idParam, request.params);
    await requireAgent(app.db, id);
    const query = parse(logsQuery, request.query);
    const limit = query.limit ?? 50;
    const rows = await app.db
      .select()
      .from(agentLogs)
      .where(
        query.event
          ? and(eq(agentLogs.agentId, id), eq(agentLogs.event, query.event))
          : eq(agentLogs.agentId, id),
      )
      .orderBy(desc(agentLogs.createdAt))
      .limit(limit);
    return { logs: rows.map(toLogRecord) };
  });

  app.get("/agents/:id/logs/:log_id", async (request) => {
    const { id, log_id } = parse(logParam, request.params);
    await requireAgent(app.db, id);
    const [row] = await app.db
      .select()
      .from(agentLogs)
      .where(and(eq(agentLogs.id, log_id), eq(agentLogs.agentId, id)));
    if (!row) {
      throw new HathError(404, "log_not_found", `log ${log_id} not found for agent ${id}`);
    }
    return { log: toLogRecord(row) };
  });

  app.get("/agents/:id/thread", async (request) => {
    const { id } = parse(idParam, request.params);
    const query = parse(threadQuery, request.query);
    const before = parseCursor(query.before, 1);
    await requireAgent(app.db, id);
    return loadThreadPage(app.db, id, { limit: query.limit, ...(before !== undefined ? { before } : {}), now: Date.now() * 1000 });
  });

  app.get("/agents/:id/work/:work_id", async (request) => {
    const { id, work_id } = parse(workParam, request.params);
    const query = parse(workQuery, request.query);
    const before = parseCursor(query.before, 1);
    await requireAgent(app.db, id);
    const page = await loadWorkPage(app.db, id, work_id, { limit: query.limit, ...(before !== undefined ? { before } : {}), now: Date.now() * 1000 });
    return { entries: page.entries, next_before: page.next_before, in_flight: page.running ? app.runtime.thoughts.current(id) : null };
  });

  // BRIDGE: removed once both apps read /thread (see tracked cleanup)
  app.get("/agents/:id/runs", async (request) => {
    const { id } = parse(idParam, request.params);
    await requireAgent(app.db, id);
    const query = parse(runsQuery, request.query);
    const rows = await listRuns(app.db, id, {
      limit: query.limit + 1,
      ...(query.before_started_at !== undefined && query.before_id !== undefined
        ? { before: { startedAt: new Date(query.before_started_at), id: query.before_id } }
        : {}),
    });
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      runs: await loadRunRecords(app.db, id, page),
      next_before:
        rows.length > query.limit && last !== undefined
          ? { started_at: last.startedAt.toISOString(), id: last.id }
          : null,
    };
  });

  // BRIDGE: removed once both apps read /thread (see tracked cleanup)
  app.get("/agents/:id/runs/:run_id", async (request) => {
    const { id, run_id } = parse(runParam, request.params);
    await requireAgent(app.db, id);
    const run = await requireRun(app.db, id, run_id);
    const [record] = await loadRunRecords(app.db, id, [run]);
    return { run: record, entries: await loadRunEntries(app.db, run), in_flight: run.endedAt === null ? app.runtime.thoughts.inFlight(id, run.id) : null };
  });

  app.post("/agents/:id/stop", async (request) => {
    const { id } = parse(idParam, request.params);
    await requireAgent(app.db, id);
    const stopped = await app.runtime.stop(id, "ankur");
    app.runtime.events.emit({ type: "sessions_changed", at: new Date().toISOString() });
    app.runtime.presenceFeed.touch(id);
    return stopped;
  });

  app.post("/agents/:id/sessions/:task_id/halt", async (request) => {
    const { id, task_id } = parse(sessionParam, request.params);
    await requireAgent(app.db, id);
    const [, kind, taskId] = task_id.split("/") as [string, "browser" | "terminal", string];
    const owned = (await app.runtime.sessions.snapshot()).some(
      (task) => task.task === task_id && (task.owner === id || task.steered_by === id),
    );
    if (!owned) {
      throw new HathError(404, "task_not_found", `agent ${id} has no task ${task_id}`);
    }
    const halted = await app.nas.haltTask(kind, taskId).catch((err: unknown) => {
      if (err instanceof HathError && err.statusCode === 404) {
        throw new HathError(404, "task_not_found", err.message);
      }
      if (err instanceof HathError && err.statusCode === 409) {
        throw new HathError(409, "task_conflict", err.message);
      }
      throw err;
    });
    app.runtime.events.emit({ type: "sessions_changed", at: new Date().toISOString() });
    return { task: toAgentSession(halted) };
  });

  app.get("/agents/:id/sessions/:task_id/log", async (request) => {
    const { id, task_id } = parse(sessionParam, request.params);
    const query = parse(sessionLogQuery, request.query);
    await requireAgent(app.db, id);
    const [, kind, taskId] = task_id.split("/") as [string, "browser" | "terminal", string];
    const readLog = (afterSeq: number, limit: number) =>
      app.nas.getTaskLog(kind, taskId, { afterSeq, limit }).catch((err: unknown) => {
        if (err instanceof HathError && err.statusCode === 404) {
          throw new HathError(404, "task_not_found", err.message);
        }
        throw err;
      });
    const live = (await app.runtime.sessions.snapshot()).some(
      (task) => task.task === task_id && (task.owner === id || task.steered_by === id),
    );
    const page = await readLog(query.after_seq, query.limit);
    if (!live) {
      const first = query.after_seq === 0 ? page : await readLog(0, 1000);
      const involved = first.entries.some((entry) => entry.agent === id || (entry.type === "steer" && entry.from === id));
      if (!involved) {
        throw new HathError(404, "task_not_found", `agent ${id} has no task ${task_id}`);
      }
    }
    return page;
  });

  app.get("/logs", async (request) => {
    const query = parse(logsQuery, request.query);
    const limit = query.limit ?? 50;
    const rows = await app.db
      .select()
      .from(agentLogs)
      .where(query.event ? eq(agentLogs.event, query.event) : undefined)
      .orderBy(desc(agentLogs.createdAt))
      .limit(limit);
    return { logs: rows.map(toLogRecord) };
  });
}
