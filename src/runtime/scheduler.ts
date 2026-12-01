/**
 * The ticker: wakes the agents whose waits are due, tells agents their answer time passed, fires due
 * reminders and sweeps the file caches. A reminder with a job fires into it; one without opens a
 * fresh job of its own with no requester and closes its previous run's.
 */

import { and, asc, eq, inArray, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, jobs, reminders, type ReminderRow } from "../db/schema.js";
import type { WakeOrigin } from "../types/domain.js";
import { recordActivity } from "./activity.js";
import { deliverAgentMessage, type DeliverDeps } from "./deliver.js";
import type { EventBus } from "./events.js";
import { OPEN_STATES } from "./jobs.js";
import { openRunJob } from "./job-of.js";
import { nextRunAfter } from "./reminders.js";
import type { WakeActivity } from "./wake-activity.js";
import { SWEEP_INTERVAL_MS } from "./retention.js";
import type { TranscriptStore } from "./transcript.js";
import { checkAnswerBy } from "./answer-by.js";
import { checkDueWatches, type WatchDeps } from "./watches.js";

type SchedulerLog = {
  error: (obj: unknown, msg?: string) => void;
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
};

export type Scheduler = {
  start(): void;
  stop(): void;
  /** One tick pass. Optional `now` is for tests (DST / catch-up). */
  tick(now?: Date): Promise<void>;
};

/** A reminder that came due: the row as it was, and the run it fired for (its `run`th, from 1). */
type Fired = { row: ReminderRow; firedAt: Date; run: number };

/** The most characters of a note an activity row keeps. */
const NOTE_DIGEST_CHARS = 160;

function clip(text: string, limit: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= limit ? line : `${line.slice(0, limit)}…`;
}

/**
 * Polls every `tickSeconds`: sweeps the file caches once a day, wakes each agent
 * whose wait is due, tells each whose Ankur job is past its answer time, fires due reminders.
 */
export function createScheduler(opts: {
  db: Db;
  transcript: TranscriptStore;
  events: EventBus;
  enqueue: (agentId: string, reason?: string, origin?: WakeOrigin) => string;
  /** Cancels the model call of a running loop (see engine.ts). */
  preempt: (agentId: string, jobId: string) => void;
  /** Told of each message a firing delivers, so the woken wake reports its count. */
  wakeActivity: WakeActivity;
  /** `runtime.answer_by_minutes`. */
  answerByMinutes: number;
  log: SchedulerLog;
  tickSeconds: number;
  /** What a due wait needs (see watches.ts). */
  watches: WatchDeps;
  /** The cache retention sweep (see retention.ts), run on the first tick and then daily. */
  sweep: (now: Date) => Promise<void>;
}): Scheduler {
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticking = false;
  let lastSweep: Date | undefined;
  const deliver: DeliverDeps = {
    db: opts.db,
    transcript: opts.transcript,
    events: opts.events,
    enqueue: opts.enqueue,
    preempt: opts.preempt,
    wakeActivity: opts.wakeActivity,
    answerByMinutes: opts.answerByMinutes,
  };

  /**
   * advanceDue takes every due active reminder, at most once: a one-shot is deleted, a cadence
   * moves to its next run after `now` (a run missed while hath was down fires once, not once per
   * missed run) or goes inactive when `until` or `max_runs` ends it. Returns what fired.
   */
  async function advanceDue(now: Date): Promise<Fired[]> {
    return opts.db.transaction(async (tx) => {
      const due = await tx
        .select()
        .from(reminders)
        .where(and(eq(reminders.active, true), lte(reminders.nextRunAt, now)))
        .orderBy(asc(reminders.nextRunAt))
        .for("update");
      const fired: Fired[] = [];
      for (const row of due) {
        const run = row.runs + 1;
        if (row.recurrence === null) {
          await tx.delete(reminders).where(eq(reminders.id, row.id));
        } else {
          const ended = row.recurrence.max_runs !== null && run >= row.recurrence.max_runs;
          const next = ended ? null : nextRunAfter(row.recurrence, now, row.nextRunAt);
          await tx
            .update(reminders)
            .set({ runs: run, lastRunAt: row.nextRunAt, ...(next === null ? { active: false } : { nextRunAt: next }) })
            .where(eq(reminders.id, row.id));
        }
        const latenessMs = now.getTime() - row.nextRunAt.getTime();
        if (latenessMs > opts.tickSeconds * 2 * 1000) {
          opts.log.warn(
            { code: "schedule_late", reminder_id: row.id, fired_at: row.nextRunAt.toISOString(), lateness_ms: latenessMs },
            "reminder caught up late",
          );
        }
        fired.push({ row, firedAt: row.nextRunAt, run });
      }
      return fired;
    });
  }

  /** agentIsActive is true when `agentId` exists and is not retired; a firing for any other is logged and dropped. */
  async function agentIsActive(agentId: string, what: Record<string, string>): Promise<boolean> {
    const [target] = await opts.db.select().from(agents).where(eq(agents.id, agentId));
    if (target === undefined || !target.active) {
      opts.log.error({ code: "schedule_target_unavailable", agent_id: agentId, reason: target === undefined ? "missing" : "retired", ...what }, "schedule target unavailable");
      return false;
    }
    return true;
  }

  /** The words a firing wakes the agent with, and the start of its notice. */
  function named(row: ReminderRow): string {
    return row.title === null ? "your reminder" : `your reminder "${row.title}"`;
  }

  /**
   * fireFresh opens a job for one firing of a reminder with no job: its previous run's job is
   * done, the firing is a notice of the agent to itself that wakes it, and the job has no
   * requester. The wake header shows the reminder's note.
   */
  async function fireFresh({ row, firedAt }: Fired): Promise<void> {
    if (row.lastJobId !== null) {
      await opts.db
        .update(jobs)
        .set({ state: "done", updatedAt: new Date() })
        .where(and(eq(jobs.id, row.lastJobId), inArray(jobs.state, [...OPEN_STATES])));
    }
    let jobId = "";
    await deliverAgentMessage(deliver, {
      fromAgentId: row.agentId,
      toAgentId: row.agentId,
      // A one-shot's row is gone once it fires, so its note travels in the notice; a cadence's note is in the wake header.
      content: row.recurrence === null ? `[Reminder${row.title === null ? "" : ` "${row.title}"`}] ${row.note}` : `${named(row).replace(/^y/, "Y")} fired at ${firedAt.toISOString()}.`,
      notice: row.recurrence === null ? "reminder" : "routine",
      wokenBy: named(row),
      scheduleId: row.id,
      opens: async (message) => {
        jobId = (await openRunJob(opts.db, { agentId: row.agentId, seq: message.seq, reminderId: row.id, requesterId: row.agentId })).id;
        return jobId;
      },
    });
    if (row.recurrence !== null) {
      await opts.db.update(reminders).set({ lastJobId: jobId }).where(eq(reminders.id, row.id));
    }
    await recordActivity(opts.db, { agentId: row.agentId, jobId, kind: "reminder", subject: row.title ?? clip(row.note, 60), digest: "fired" });
  }

  /**
   * fireIntoJob wakes the agent in the reminder's job, which a done or blocked job returns to
   * open, with the note it left. A stopped job takes no reminder: a one-shot is dropped, and a
   * cadence on that job ends.
   */
  async function fireIntoJob({ row, run }: Fired): Promise<void> {
    const [target] = await opts.db.select().from(jobs).where(eq(jobs.id, row.jobId!));
    if (target === undefined || target.state === "stopped") {
      opts.log.info({ code: "reminder_job_stopped", reminder_id: row.id, job_id: row.jobId }, "reminder dropped: its job was stopped");
      if (row.recurrence !== null) {
        await opts.db.update(reminders).set({ active: false }).where(eq(reminders.id, row.id));
      }
      return;
    }
    if (!(OPEN_STATES as readonly string[]).includes(target.state)) {
      await opts.db.update(jobs).set({ state: "open", closedSeq: null, updatedAt: new Date() }).where(eq(jobs.id, target.id));
    }
    const head = row.recurrence === null ? "[Reminder" : `[Reminder, run ${run}${row.recurrence.max_runs === null ? "" : ` of ${row.recurrence.max_runs}`}`;
    await deliverAgentMessage(deliver, {
      fromAgentId: row.agentId,
      toAgentId: row.agentId,
      content: `${head}${row.title === null ? "" : ` "${row.title}"`}] ${row.note}`,
      notice: "reminder",
      wokenBy: named(row),
      scheduleId: row.id,
      jobId: target.id,
    });
    if (row.recurrence !== null) {
      await opts.db.update(reminders).set({ lastJobId: target.id }).where(eq(reminders.id, row.id));
    }
    await recordActivity(opts.db, { agentId: row.agentId, jobId: target.id, kind: "reminder", subject: row.title ?? clip(row.note, 60), digest: `fired: ${clip(row.note, NOTE_DIGEST_CHARS)}` });
  }

  async function fire(fired: Fired): Promise<void> {
    if (!(await agentIsActive(fired.row.agentId, { reminder_id: fired.row.id }))) {
      return;
    }
    await (fired.row.jobId === null ? fireFresh(fired) : fireIntoJob(fired));
  }

  async function tick(now = new Date()): Promise<void> {
    if (ticking) {
      return;
    }
    ticking = true;
    try {
      await checkDueWatches(opts.watches, now);
      await checkAnswerBy({ deliver, nas: opts.watches.nas }, now);
      const fired = await advanceDue(now);
      if (fired.length > 0) {
        opts.events.emit({ type: "schedules_changed", at: new Date().toISOString() });
      }
      for (const one of fired) {
        try {
          await fire(one);
        } catch (err) {
          opts.log.error({ code: "reminder_fire_failed", reminder_id: one.row.id, agent_id: one.row.agentId, err }, "reminder firing failed");
        }
      }
    } catch (err) {
      opts.log.error({ code: "schedule_tick_failed", err }, "schedule tick failed");
    }
    try {
      if (lastSweep === undefined || now.getTime() - lastSweep.getTime() >= SWEEP_INTERVAL_MS) {
        lastSweep = now;
        await opts.sweep(now);
      }
    } catch (err) {
      opts.log.error({ code: "cache_sweep_failed", err }, "cache sweep failed");
    } finally {
      ticking = false;
    }
  }

  return {
    start() {
      if (timer !== undefined) {
        return;
      }
      timer = setInterval(() => {
        void tick();
      }, opts.tickSeconds * 1000);
    },
    stop() {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
    tick,
  };
}
