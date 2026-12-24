/**
 * Agent runtime: each agent's work, its lock, interrupts, its rolling window, and the agent's loop.
 * An agent's work starts when something reaches it while it has none in progress and ends when
 * every pass queued in it has finished; it lives in memory only. Enqueueing always queues a pass;
 * the agent's lock serializes passes so a second message is not dropped while the agent is busy. A
 * pass that finds nothing new since the agent last yielded ends without a model call, because a
 * request whose history ends on an assistant turn is rejected by chat providers. When work ends,
 * `agents.handled_seq` moves to the newest message it was queued for; a pass that fails writes a
 * `failure` log row.
 */

import { eq, sql } from "drizzle-orm";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { writeAgentLog } from "../db/logs.js";
import { insertUtterance } from "../db/messages.js";
import { agents, watches } from "../db/schema.js";
import type { DwarClient } from "../dwar/client.js";
import type { GharClient } from "../ghar/client.js";
import type { NasClient } from "../nas/client.js";
import type { YaadClient } from "../yaad/client.js";
import type { DwarChatRequest, DwarChatResponse, DwarToolUseBlock, RoutedMessage } from "../types/domain.js";
import { arrivalsSince, assembleContext, assembleRouterContext, loadWindow, routerUtterance } from "./context.js";
import { deliverAgentMessage, type DeliverDeps } from "./deliver.js";
import { EventBus } from "./events.js";
import { startNotifications, type Notifications } from "./notifications.js";
import { createPlanAlerts } from "./plan-alerts.js";
import { DeviceGateway } from "./devices.js";
import { AgentLocks } from "./locks.js";
import { runAgentLoop } from "./loop.js";
import { Interrupts } from "./interrupts.js";
import { stopAgent, type StopResult } from "./stop.js";
import { HostSessions } from "./sessions.js";
import { HelperReports } from "./helper-reports.js";
import type { FileStore } from "./files.js";
import { armImplicitWait, clearWatch, watchOf } from "./watches.js";
import { ToolDebounce } from "./tool-debounce.js";
import { executeTool, type ToolContext, type ToolExecResult } from "./tools.js";
import type { ToolCallerKind } from "../tools/shared.js";
import { TranscriptStore } from "./transcript.js";
import { ContextWindow, ContextWindows, type FitReport, type WindowLimits } from "./window.js";
import { settledResultChars } from "./tool-set.js";
import { ROUTER_KEY } from "./router.js";
import { callModel, prepareStep, runStep, stepRequest, type StepDeps } from "./step.js";
import { SEND_MESSAGE } from "../types/domain.js";
import { sweepCaches } from "./retention.js";
import { createScheduler, type Scheduler } from "./scheduler.js";
import { WorkFeed } from "./work-feed.js";
import { presenceOf, PresenceTracker, THINKING, toolActivity } from "./presence.js";
import { PresenceFeed, ThoughtFeed } from "./presence-feed.js";
import type { AgentPresence } from "../types/domain.js";

export type RuntimeLog = {
  error: (obj: unknown, msg?: string) => void;
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
};

export type Runtime = {
  /** Recent notifications, read back by id (see notifications.ts). */
  notifications: Notifications;
  locks: AgentLocks;
  interrupts: Interrupts;
  transcript: TranscriptStore;
  events: EventBus;
  devices: DeviceGateway;
  sessions: HostSessions;
  files: FileStore;
  /** Follows Nas's event stream and delivers helper reports to their agents. */
  helperReports: HelperReports;
  scheduler: Scheduler;
  /** What delivering a message needs, for the routes that deliver as Ankur. */
  deliver: DeliverDeps;
  /** Queue a pass of the agent, starting its work when it has none; `seq` is the message that asks for it, null for none. */
  enqueue: (agentId: string, seq: number | null) => void;
  /** Coalesced `work_changed` events (see work-feed.ts). */
  work: WorkFeed;
  /** Each running agent's step in flight, for `presence` (see presence.ts). */
  presence: PresenceTracker;
  /** Coalesced `agent_presence` events (see presence-feed.ts). */
  presenceFeed: PresenceFeed;
  /** Throttled `agent_thought` events from each model call's streamed thinking (see presence-feed.ts). */
  thoughts: ThoughtFeed;
  /** Whether the agent has work in progress. */
  working: (agentId: string) => boolean;
  /** Ends the agent's running loop, holds what is queued for it and halts its helper tasks (see stop.ts). */
  stop: (agentId: string, by: string) => Promise<StopResult>;
  waitUntilIdle: () => Promise<void>;
  /** Run the router on one utterance from Ankur; resolves with every message it sent as him. */
  route: (content: string) => Promise<RoutedMessage[]>;
  toolContext: (callerId: string | null, callerKind?: ToolCallerKind) => ToolContext;
};

/** What the engine holds for an agent while it is busy: the lock's queue and the handled cursor's next value. */
type Busy = {
  startedAt: Date;
  /** Passes queued or running in it; the work ends when the last finishes. */
  passes: number;
  /** The newest message a pass was queued for: `handled_seq` once the agent goes idle. */
  seq: number | null;
};

/** Wire locks, interrupts and the agent loop for one process. */
export function createRuntime(opts: {
  db: Db;
  dwar: DwarClient;
  yaad: YaadClient;
  ghar: GharClient;
  nas: NasClient;
  config: Config;
  log: RuntimeLog;
}): Runtime {
  const locks = new AgentLocks();
  const interrupts = new Interrupts();
  /**
   * Per agent, the failure it last reported (request ids stripped), until one of its
   * passes next finishes cleanly: the same failure on every pass during an outage is reported
   * once, since each report starts a watcher that would fail the same way.
   */
  const reportedFailures = new Map<string, string>();
  const transcript = new TranscriptStore();
  const events = new EventBus(opts.log);
  const notifications = startNotifications(events);
  const devices = new DeviceGateway(events, opts.config.devices.timeout_ms);
  const sessions = new HostSessions(opts.nas);
  const files: FileStore = { nas: opts.nas, dir: opts.config.files.dir };
  const toolDebounce = new ToolDebounce({
    base_ms: opts.config.runtime.tool_debounce_base_ms,
    max_ms: opts.config.runtime.tool_debounce_max_ms,
  });
  const limits: WindowLimits = {
    limitTokens: opts.config.runtime.prompt_limit_tokens,
    marginTokens: opts.config.runtime.prompt_margin_tokens,
    trimTokens: opts.config.runtime.prompt_trim_tokens,
    filesDir: opts.config.files.dir,
    settledResultChars,
  };
  const windows = new ContextWindows(limits);
  const active = new Map<string, Busy>();
  const work = new WorkFeed(events);
  const presence = new PresenceTracker();
  const presenceFeed = new PresenceFeed(events, loadPresence, opts.log);
  presenceFeed.start();
  const thoughts = new ThoughtFeed(events);
  let pending = 0;
  const idleWaiters: Array<() => void> = [];

  function track(work: Promise<void>): void {
    pending += 1;
    void work.finally(() => {
      pending -= 1;
      if (pending === 0) {
        const waiters = idleWaiters.splice(0);
        for (const waiter of waiters) {
          waiter();
        }
      }
    });
  }

  function waitUntilIdle(): Promise<void> {
    if (pending === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
    });
  }

  /**
   * enqueue queues a pass on the agent's work, starting it when it has none. The agent's lock
   * serializes passes; dropping one here would lose a second message that arrives while the agent
   * is busy.
   */
  function enqueue(agentId: string, seq: number | null): void {
    const current = active.get(agentId) ?? startWork(agentId);
    current.passes += 1;
    if (seq !== null) {
      current.seq = Math.max(current.seq ?? seq, seq);
    }
    track(runAgent(agentId, current, interrupts.generation(agentId)));
  }

  /** startWork marks the agent busy: presence shows it working, and `work_changed` goes out. */
  function startWork(agentId: string): Busy {
    const current: Busy = { startedAt: new Date(), passes: 0, seq: null };
    active.set(agentId, current);
    presence.workStarted(agentId, current.startedAt);
    work.touch(agentId);
    presenceFeed.touch(agentId);
    return current;
  }

  /**
   * endWork marks the agent idle once its last pass finished: its steps settle in the window
   * (see ContextWindow.settle), `handled_seq` moves to the newest message a pass was queued for,
   * and `work_changed` goes out at once.
   */
  async function endWork(agentId: string, current: Busy): Promise<void> {
    windows.get(agentId).settle();
    active.delete(agentId);
    presence.workEnded(agentId);
    if (current.seq !== null) {
      await opts.db
        .update(agents)
        .set({ handledSeq: sql`greatest(${agents.handledSeq}, ${current.seq})` })
        .where(eq(agents.id, agentId));
    }
    work.idle(agentId);
    presenceFeed.touch(agentId);
  }

  /** background keeps `work` in the idle count and logs a failure, since nothing awaits it. */
  function background(work: Promise<void>): void {
    track(
      work.catch((err: unknown) => {
        opts.log.error({ err, code: "background_failed" }, "background work failed");
      }),
    );
  }

  function working(agentId: string): boolean {
    return active.has(agentId);
  }

  /** preempt cancels the model call the agent's running loop has out, so what just arrived is read before the call's answer is acted on. */
  function preempt(agentId: string): void {
    if (active.has(agentId)) {
      interrupts.preempt(agentId);
    }
  }

  /** loadPresence reads one agent's presence now; Nas is asked only when its watch names a helper task. */
  async function loadPresence(agentId: string): Promise<AgentPresence> {
    const watch = await watchOf(opts.db, agentId);
    const tasks = watch?.targets.some((target) => target.startsWith("task/")) === true ? await sessions.snapshot() : [];
    return presenceOf({ working: active.has(agentId), work: presence.work(agentId), watch, tasks });
  }

  /** noteActivity records what the agent's work does now and, when that changed, touches its presence. */
  function noteActivity(agentId: string, activity: string | null): void {
    if (presence.setActivity(agentId, activity)) {
      presenceFeed.touch(agentId);
    }
  }

  function stop(agentId: string, by: string): Promise<StopResult> {
    return stopAgent({ db: opts.db, nas: opts.nas, interrupts }, agentId, by);
  }

  const deliverDeps: DeliverDeps = { db: opts.db, transcript, events, enqueue, preempt, work };
  const scheduler = createScheduler({
    planAlerts: createPlanAlerts({ yaad: opts.yaad, events, log: opts.log }),
    db: opts.db,
    events,
    deliver: deliverDeps,
    log: opts.log,
    tickSeconds: opts.config.schedule.tick_seconds,
    watches: { deliver: deliverDeps, nas: opts.nas, backoff: opts.config.runtime.wait_backoff_minutes, log: opts.log },
    sweep: async (now) => {
      const swept = await sweepCaches(files, opts.config.files.cache_retention_days, now);
      opts.log.info({ code: "cache_swept", files: swept }, "cache sweep done");
    },
  });

  const helperReports = new HelperReports({
    nas: opts.nas,
    deliver: deliverDeps,
    log: opts.log,
  });

  const runtime: Runtime = {
    notifications,
    locks,
    interrupts,
    transcript,
    events,
    devices,
    sessions,
    files,
    helperReports,
    scheduler,
    deliver: deliverDeps,
    enqueue,
    work,
    presence,
    presenceFeed,
    thoughts,
    working,
    stop,
    waitUntilIdle,
    route,
    toolContext,
  };

  function toolContext(callerId: string | null, callerKind: ToolCallerKind = callerId === null ? "router" : "agent"): ToolContext {
    const stopCount = callerId === null ? 0 : interrupts.generation(callerId);
    return {
      db: opts.db,
      callerId,
      callerKind,
      yaad: opts.yaad,
      ghar: opts.ghar,
      nas: opts.nas,
      dwar: opts.dwar,
      devices,
      locks,
      transcript,
      events,
      sessions,
      files,
      callId: null,
      background,
      toolDebounce,
      enqueue,
      preempt,
      work,
      working,
      workSince: callerId === null ? null : (active.get(callerId)?.startedAt ?? null),
      stopped: () => callerId !== null && interrupts.heldSince(callerId, stopCount),
      log: opts.log,
    };
  }

  /**
   * Acquire the agent's lock and run one pass of its loop. A pass queued before a stop of the
   * agent is dropped when it gets the lock, so a stop holds until something new is addressed to
   * it. A pass that failed is logged as a `failure` row, reported and not retried. Passes wait for
   * the lock without a deadline, so none is dropped. The pass that finishes last ends the work.
   */
  async function runAgent(agentId: string, current: Busy, queuedAt: number): Promise<void> {
    let release: (() => void) | undefined;
    try {
      release = await locks.acquire(agentId, null);
      if (interrupts.heldSince(agentId, queuedAt)) {
        opts.log.info({ code: "pass_held", agentId }, "queued pass dropped: the agent was stopped after it was queued");
        return;
      }
      const [agent] = await opts.db.select().from(agents).where(eq(agents.id, agentId));
      if (!agent || !agent.active) {
        return;
      }
      const window = windows.get(agentId);
      if (window.needsLoad(new Date())) {
        await loadWindow(opts.db, transcript, window, agentId, limits.limitTokens);
      }
      await runAgentLoop(loopDeps(agentId, window));
      reportedFailures.delete(agentId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      opts.log.error({ err, agentId, code: "pass_failed" }, "pass failed");
      await writeAgentLog(opts.db, { agentId, event: "failure", payload: { error: message } }).catch((logErr: unknown) => {
        opts.log.error({ err: logErr, agentId, code: "pass_failed_log_failed" }, "recording the failed pass failed");
      });
      work.touch(agentId);
      const failure = message.replace(/req_[A-Za-z0-9]+/g, "req");
      if (reportedFailures.get(agentId) === failure) {
        opts.log.warn({ code: "pass_failure_repeat", agentId }, "pass failed again with the error already reported");
      } else {
        reportedFailures.set(agentId, failure);
        events.emit({ type: "agent_failed", agent_id: agentId, at: new Date().toISOString() });
        await reportFailure(agentId, message).catch((reportErr: unknown) => {
          opts.log.error({ err: reportErr, agentId }, "failure report failed");
        });
      }
    } finally {
      release?.();
      current.passes -= 1;
      if (current.passes === 0) {
        await endWork(agentId, current).catch((endErr: unknown) => {
          opts.log.error({ err: endErr, agentId, code: "work_end_failed" }, "closing the agent's work failed");
        });
      }
    }
  }

  /**
   * reportFailure tells every agent waiting on the failed one that its work stopped, as a
   * failure report that wakes it, so it does not wait on a dead worker. Ankur gets no report, only the
   * notification that the agent stopped (see notifications.ts), never the error's words. Tool errors never get here: they come back
   * to the model as tool results.
   */
  async function reportFailure(agentId: string, message: string): Promise<void> {
    const waiting = await opts.db.select({ agentId: watches.agentId }).from(watches).where(sql`${agentId} = any(${watches.targets})`);
    for (const watcher of waiting) {
      await deliverAgentMessage(deliverDeps, {
        fromAgentId: agentId,
        toAgentId: watcher.agentId,
        content: `${agentId} stopped before finishing because of an error: ${message}. Work after its last update was not done; message ${agentId} to try again.`,
        report: "failure",
      });
    }
  }

  /** Tool execution and audit logging for an agent's work, or the router's request when agentId is null. */
  function runHelpers(agentId: string | null) {
    const exec = (call: DwarToolUseBlock) => executeTool(toolContext(agentId), call);
    const write = async (event: "response" | "tool_result", payload: Record<string, unknown>) => {
      await writeAgentLog(opts.db, { agentId, event, payload });
      if (agentId !== null) {
        work.touch(agentId);
      }
    };
    const logResponse = (response: DwarChatResponse, window: FitReport) =>
      write("response", { provider: response.provider, stop_reason: response.stop_reason, content: response.content, usage: response.usage, window });
    const logAborted = () =>
      write("response", {
        stop_reason: "aborted",
        aborted: true,
        content: [],
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      });
    const logToolResult = (call: DwarToolUseBlock, result: ToolExecResult) =>
      write("tool_result", { tool_use_id: call.id, name: call.name, content: result.content, is_error: result.isError, ...result.audit });
    return { exec, logResponse, logAborted, logToolResult };
  }

  /**
   * One router request. The router is ephemeral: each request sees only this utterance — no
   * earlier request, nothing sent as Ankur, no reply to him, and nothing that arrives meanwhile.
   * The utterance is stored as a `utterance` message, which belongs to no conversation. Loops the
   * model on Dwar's context-free chat/complete until it yields. Requests are serialized. Nothing
   * caps the loop.
   */
  async function route(content: string): Promise<RoutedMessage[]> {
    const release = await locks.acquire(ROUTER_KEY, opts.config.runtime.router_queue_timeout_ms);
    try {
      await insertUtterance(opts.db, content);
      const helpers = runHelpers(null);
      const sent: RoutedMessage[] = [];
      const window = new ContextWindow(limits);
      window.loaded = true;
      window.pushMessages([routerUtterance(content)], 0);
      const deps: StepDeps = {
        agentId: ROUTER_KEY,
        window,
        toolChoice: "any",
        tagTurns: false,
        assemble: () => assembleRouterContext({ db: opts.db, serviceRoot: opts.config.serviceRoot }),
        arrivalsSince: (afterSeq: number) => ({ texts: [], throughSeq: afterSeq }),
        call: (request: DwarChatRequest) => opts.dwar.complete(request, "hath/router"),
        executeTool: async (call: DwarToolUseBlock) => {
          const result = await helpers.exec(call);
          if (call.name === SEND_MESSAGE && !result.isError) {
            sent.push(JSON.parse(result.content) as RoutedMessage);
          }
          return result;
        },
        logResponse: helpers.logResponse,
        logToolResult: helpers.logToolResult,
      };
      for (;;) {
        const assembled = await prepareStep(deps);
        const response = await callModel(deps, stepRequest(deps, assembled));
        if (response === null) {
          throw new Error("the router's model call was cancelled, and nothing cancels it");
        }
        if (await runStep(deps, response, () => false)) {
          return sent;
        }
      }
    } finally {
      release();
    }
  }

  /** One pass's deps: the agent's context and window, its folds of arrivals, its tools and its log. */
  function loopDeps(agentId: string, window: ContextWindow) {
    const helpers = runHelpers(agentId);
    return {
      agentId,
      window,
      toolChoice: "auto" as const,
      tagTurns: true,
      assemble: () => assembleContext({ db: opts.db, agentId, serviceRoot: opts.config.serviceRoot }),
      arrivalsSince: (afterSeq: number) => arrivalsSince(transcript, agentId, afterSeq),
      executeTool: (call: DwarToolUseBlock) => {
        noteActivity(agentId, toolActivity(call));
        return helpers.exec(call);
      },
      logResponse: helpers.logResponse,
      logToolResult: helpers.logToolResult,
      call: (request: DwarChatRequest, signal?: AbortSignal) => {
        noteActivity(agentId, THINKING);
        const step = thoughts.stepStarted(agentId);
        const hooks = { onThinking: (delta: string) => thoughts.thinking(step, delta), onRetry: () => thoughts.retried(step) };
        return opts.dwar.agent(request, `hath/${agentId}`, signal, hooks).finally(() => thoughts.stepEnded(step));
      },
      interrupts,
      woke: () => clearWatch(opts.db, agentId),
      watchPending: () => armImplicitWait({ db: opts.db, nas: opts.nas, log: opts.log }, agentId, opts.config.runtime.wait_backoff_minutes),
      logAborted: helpers.logAborted,
    };
  }

  return runtime;
}
