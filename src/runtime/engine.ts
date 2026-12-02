/**
 * Agent runtime: runs, run locks, interrupts, each agent's rolling window, and the agent's loop.
 * A run is one stretch of an agent's work: it starts when something reaches an agent that has none
 * in progress and ends when every pass queued in it has finished. Enqueueing always queues a pass;
 * the run lock serializes passes so a second message is not dropped while the agent is busy. A
 * pass that finds nothing new since the agent last yielded ends without a model call, because a
 * request whose history ends on an assistant turn is rejected by chat providers.
 */

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { writeAgentLog } from "../db/logs.js";
import { insertUtterance } from "../db/messages.js";
import { endRun, insertRun } from "../db/runs.js";
import { agents, watches } from "../db/schema.js";
import type { DwarClient } from "../dwar/client.js";
import type { GharClient } from "../ghar/client.js";
import type { NasClient } from "../nas/client.js";
import type { YaadClient } from "../yaad/client.js";
import type { DwarChatRequest, DwarChatResponse, DwarToolUseBlock, RoutedMessage } from "../types/domain.js";
import { arrivalsSince, assembleContext, assembleRouterContext, loadWindow, routerUtterance } from "./context.js";
import { deliverAgentMessage, type DeliverDeps } from "./deliver.js";
import { EventBus } from "./events.js";
import { DeviceGateway } from "./devices.js";
import { RunLocks } from "./locks.js";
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
import { ContextWindow, ContextWindows, type WindowLimits } from "./window.js";
import { ROUTER_KEY } from "./router.js";
import { callModel, prepareStep, runStep, stepRequest, type StepDeps } from "./step.js";
import { SEND_MESSAGE } from "../types/domain.js";
import { sweepCaches } from "./retention.js";
import { createScheduler, type Scheduler } from "./scheduler.js";
import { RunActivity } from "./run-activity.js";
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
  locks: RunLocks;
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
  /** Queue a pass of the agent; returns the id of the run it opens or joins. `openedBy` is the message that asks for it, recorded when it opens the run. */
  enqueue: (agentId: string, openedBy: string | null) => string;
  /** BRIDGE: removed once both apps read /thread (see tracked cleanup). Coalesced `run_activity` events (see run-activity.ts). */
  runActivity: RunActivity;
  /** Coalesced `work_changed` events (see work-feed.ts). */
  work: WorkFeed;
  /** Each running agent's step in flight, for `presence` (see presence.ts). */
  presence: PresenceTracker;
  /** Coalesced `agent_presence` events (see presence-feed.ts). */
  presenceFeed: PresenceFeed;
  /** Throttled `agent_thought` events from each model call's streamed thinking (see presence-feed.ts). */
  thoughts: ThoughtFeed;
  /** The id of the agent's run in progress, or null when it has none. */
  runOf: (agentId: string) => string | null;
  /** Ends the agent's running loop, holds what is queued for it and halts its helper tasks (see stop.ts). */
  stop: (agentId: string, by: string) => Promise<StopResult>;
  waitUntilIdle: () => Promise<void>;
  /** Run the router on one utterance from Ankur; resolves with every message it sent as him. */
  route: (content: string) => Promise<RoutedMessage[]>;
  toolContext: (callerId: string | null, callerKind?: ToolCallerKind) => ToolContext;
};

/** An agent's run in progress. */
type ActiveRun = {
  id: string;
  /** Passes queued or running in it; the run ends when the last finishes. */
  passes: number;
  /** Why a pass failed, recorded on the run's row. */
  error: string | null;
  /** Settles once the run's row is written. */
  recorded: Promise<void>;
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
  const locks = new RunLocks();
  const interrupts = new Interrupts();
  /**
   * Per agent, the run failure it last reported (request ids stripped), until one of its
   * passes next finishes cleanly: the same failure on every run during an outage is reported
   * once, since each report starts a watcher that would fail the same way.
   */
  const reportedFailures = new Map<string, string>();
  const transcript = new TranscriptStore();
  const events = new EventBus(opts.log);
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
  };
  const windows = new ContextWindows(limits);
  const active = new Map<string, ActiveRun>();
  const runActivity = new RunActivity(opts.db, events, opts.log);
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
   * enqueue queues a pass on the agent's run, starting a run when it has none. The run lock
   * serializes passes; dropping one here would lose a second message that arrives while the
   * agent is busy. Returns the id of the run the pass joins.
   */
  function enqueue(agentId: string, openedBy: string | null): string {
    let run = active.get(agentId);
    if (run === undefined) {
      run = startRun(agentId, openedBy);
    }
    run.passes += 1;
    track(runAgent(agentId, run, interrupts.generation(agentId)));
    return run.id;
  }

  /**
   * startRun opens a run: the window replays its steps' thinking from here, presence shows it
   * working, and its row is written and announced once written, so a client that refetches on
   * `run_started` finds it. A failed write is logged; the run still runs.
   */
  function startRun(agentId: string, openedBy: string | null): ActiveRun {
    const run: ActiveRun = { id: randomUUID(), passes: 0, error: null, recorded: Promise.resolve() };
    active.set(agentId, run);
    windows.get(agentId).beginRun(run.id);
    presence.runStarted(agentId);
    run.recorded = insertRun(opts.db, { id: run.id, agentId, openedByMessageId: openedBy })
      .then(() => {
        // BRIDGE: removed once both apps read /thread (see tracked cleanup)
        events.emit({ type: "run_started", agent_id: agentId, run_id: run.id, at: new Date().toISOString() });
        work.touch(agentId);
      })
      .catch((err: unknown) => {
        opts.log.error({ err, agentId, runId: run.id, code: "run_insert_failed" }, "recording the run failed");
      });
    track(run.recorded);
    return run;
  }

  /**
   * endRunOf closes the agent's run once its last pass finished: its steps settle in the window
   * (see ContextWindow.settle), its row is closed, and its outcome announced: failed when a pass
   * died, waiting when the agent watches a task or agent, else yielded.
   */
  async function endRunOf(agentId: string, run: ActiveRun): Promise<void> {
    windows.get(agentId).settle();
    active.delete(agentId);
    presence.runEnded(agentId);
    runActivity.stop(run.id);
    thoughts.runEnded(run.id);
    await run.recorded;
    await endRun(opts.db, run.id, new Date(), run.error);
    const outcome = run.error !== null ? "failed" : (await watchOf(opts.db, agentId)) !== undefined ? "waiting" : "yielded";
    // BRIDGE: removed once both apps read /thread (see tracked cleanup)
    events.emit({ type: "run_ended", agent_id: agentId, run_id: run.id, outcome, at: new Date().toISOString() });
    work.idle(agentId);
  }

  /** background keeps `work` in the idle count and logs a failure, since nothing awaits it. */
  function background(work: Promise<void>): void {
    track(
      work.catch((err: unknown) => {
        opts.log.error({ err, code: "background_failed" }, "background work failed");
      }),
    );
  }

  function runOf(agentId: string): string | null {
    return active.get(agentId)?.id ?? null;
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
    return presenceOf({ working: active.has(agentId), run: presence.run(agentId), watch, tasks });
  }

  /** noteActivity records what the agent's run does now and, when that changed, touches its presence. */
  function noteActivity(agentId: string, activity: string | null): void {
    if (presence.setActivity(agentId, activity)) {
      presenceFeed.touch(agentId);
    }
  }

  function stop(agentId: string, by: string): Promise<StopResult> {
    return stopAgent({ db: opts.db, nas: opts.nas, interrupts }, agentId, by);
  }

  const deliverDeps: DeliverDeps = { db: opts.db, transcript, events, enqueue, preempt, runActivity, work, runOf };
  const scheduler = createScheduler({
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
    runActivity,
    work,
    presence,
    presenceFeed,
    thoughts,
    runOf,
    stop,
    waitUntilIdle,
    route,
    toolContext,
  };

  function toolContext(callerId: string | null, callerKind: ToolCallerKind = callerId === null ? "router" : "agent"): ToolContext {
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
      runActivity,
      work,
      runOf,
      runId: callerId === null ? null : runOf(callerId),
    };
  }

  /**
   * Acquire the run lock and run one pass of the agent's loop. A pass queued before a stop of the
   * agent is dropped when it gets the lock, so a stop holds until something new is addressed to
   * it. A pass that failed is reported and not retried. Passes wait for the lock without a
   * deadline, so none is dropped. The pass that finishes last ends the run.
   */
  async function runAgent(agentId: string, run: ActiveRun, queuedAt: number): Promise<void> {
    let release: (() => void) | undefined;
    try {
      release = await locks.acquire(agentId, null);
      if (interrupts.heldSince(agentId, queuedAt)) {
        opts.log.info({ code: "run_held", agentId }, "queued pass dropped: the agent was stopped after it was queued");
        return;
      }
      const [agent] = await opts.db.select().from(agents).where(eq(agents.id, agentId));
      if (!agent || !agent.active) {
        return;
      }
      const window = windows.get(agentId);
      if (!window.loaded) {
        await loadWindow(opts.db, transcript, window, agentId, limits.limitTokens);
      }
      await runAgentLoop(loopDeps(agentId, run, window));
      reportedFailures.delete(agentId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      opts.log.error({ err, agentId, runId: run.id, code: "run_failed" }, "run failed");
      run.error ??= `run failed: ${message}`;
      const failure = message.replace(/req_[A-Za-z0-9]+/g, "req");
      if (reportedFailures.get(agentId) === failure) {
        opts.log.warn({ code: "run_failure_repeat", agentId }, "run failed again with the error already reported");
      } else {
        reportedFailures.set(agentId, failure);
        await reportRunFailure(agentId, message).catch((reportErr: unknown) => {
          opts.log.error({ err: reportErr, agentId }, "failure report failed");
        });
      }
    } finally {
      release?.();
      run.passes -= 1;
      if (run.passes === 0) {
        await endRunOf(agentId, run).catch((endErr: unknown) => {
          opts.log.error({ err: endErr, agentId, runId: run.id, code: "run_end_failed" }, "closing the run failed");
        });
      }
    }
  }

  /**
   * reportRunFailure tells every agent waiting on the failed one that its work stopped, as a
   * notice that wakes it, so it does not wait on a dead worker. Ankur never gets one: hath's
   * failures are its own to log, never his to read. Tool errors never get here: they come back
   * to the model as tool results.
   */
  async function reportRunFailure(agentId: string, message: string): Promise<void> {
    const waiting = await opts.db.select({ agentId: watches.agentId }).from(watches).where(sql`${agentId} = any(${watches.targets})`);
    for (const watcher of waiting) {
      await deliverAgentMessage(deliverDeps, {
        fromAgentId: agentId,
        toAgentId: watcher.agentId,
        content: `${agentId} stopped before finishing because of an error: ${message}. Work after its last update was not done; message ${agentId} to try again.`,
        notice: "run_failed",
      });
    }
  }

  /** Tool execution and audit logging for a run. Null agentId is the router. */
  function runHelpers(agentId: string | null) {
    const exec = (call: DwarToolUseBlock) => executeTool(toolContext(agentId), call);
    const write = async (event: "response" | "tool_result", payload: Record<string, unknown>) => {
      const runId = agentId === null ? null : runOf(agentId);
      await writeAgentLog(opts.db, { agentId, runId, event, payload });
      if (agentId !== null && runId !== null) {
        runActivity.touch(agentId, runId);
      }
      if (agentId !== null) {
        work.touch(agentId);
      }
    };
    const logResponse = (response: DwarChatResponse) =>
      write("response", { provider: response.provider, stop_reason: response.stop_reason, content: response.content, usage: response.usage });
    const logAborted = () =>
      write("response", {
        stop_reason: "aborted",
        aborted: true,
        content: [],
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      });
    const logToolResult = (call: DwarToolUseBlock, result: ToolExecResult) =>
      write("tool_result", { tool_use_id: call.id, name: call.name, content: result.content, is_error: result.isError, ...result.audit });
    return { exec, logResponse, logAborted, logToolResult };
  }

  /**
   * The router's run. The router is ephemeral: each run sees only this utterance — no earlier
   * run, nothing sent as Ankur, no reply to him, and nothing that arrives mid-run. The utterance
   * is stored as a `utterance` message, which belongs to no conversation. Loops the model on
   * Dwar's context-free chat/complete until it yields. Runs are serialized. Nothing caps the loop.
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
  function loopDeps(agentId: string, run: ActiveRun, window: ContextWindow) {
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
        const step = thoughts.stepStarted(agentId, run.id);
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
