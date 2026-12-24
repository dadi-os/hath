/**
 * The ticker: wakes the agents whose waits are due, fires due reminders and sweeps the file
 * caches. A firing is a message from the agent to itself (see fire).
 */

import { and, asc, eq, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, reminders, type ReminderRow } from "../db/schema.js";
import { clip, recordActivity } from "./activity.js";
import { deliverAgentMessage, type DeliverDeps } from "./deliver.js";
import type { EventBus } from "./events.js";
import { endsBefore, nextRunAfter } from "./reminders.js";
import { SWEEP_INTERVAL_MS } from "./retention.js";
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

/** A reminder that came due: the row as it was, the run it fired for (its `run`th, from 1), and whether its agent is retired. */
type Fired = { row: ReminderRow; firedAt: Date; run: number; retired: boolean };

/** The most characters of a note an activity row keeps. */
const NOTE_DIGEST_CHARS = 160;

/**
 * Polls every `tickSeconds`: sweeps the file caches once a day, wakes each agent whose wait is
 * due, fires due reminders.
 */
export function createScheduler(opts: {
  db: Db;
  events: EventBus;
  /** How a firing is delivered (see deliver.ts). */
  deliver: DeliverDeps;
  log: SchedulerLog;
  tickSeconds: number;
  /** What a due wait needs (see watches.ts). */
  watches: WatchDeps;
  /** The plan heads-up check, run each tick (see plan-alerts.ts). */
  planAlerts: (now: Date) => Promise<void>;
  /** The cache retention sweep (see retention.ts), run on the first tick and then daily. */
  sweep: (now: Date) => Promise<void>;
}): Scheduler {
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticking = false;
  let lastSweep: Date | undefined;

  /**
   * advanceDue takes every due active reminder, at most once: a one-shot is deleted, a cadence
   * moves to its next run after `now` (a run missed while hath was down fires once, not once per
   * missed run) or goes inactive when `max_runs` ends it or its next run would pass `until`. Returns what fired.
   */
  async function advanceDue(now: Date): Promise<Fired[]> {
    return opts.db.transaction(async (tx) => {
      const due = await tx
        .select({ row: reminders, agentActive: agents.active })
        .from(reminders)
        .innerJoin(agents, eq(agents.id, reminders.agentId))
        .where(and(eq(reminders.active, true), lte(reminders.nextRunAt, now)))
        .orderBy(asc(reminders.nextRunAt))
        .for("update", { of: reminders });
      const fired: Fired[] = [];
      for (const { row, agentActive } of due) {
        const run = row.runs + 1;
        if (row.recurrence === null) {
          await tx.delete(reminders).where(eq(reminders.id, row.id));
        } else {
          const ended = row.recurrence.max_runs !== null && run >= row.recurrence.max_runs;
          const following = ended ? null : nextRunAfter(row.recurrence, now, row.nextRunAt);
          const next = following === null || endsBefore(row.recurrence, following) ? null : following;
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
        fired.push({ row, firedAt: row.nextRunAt, run, retired: !agentActive });
      }
      return fired;
    });
  }

  /**
   * fire delivers one firing: a message of kind `reminder` from the agent to itself carrying the
   * reminder's title, with its note as the text, which starts the agent like any other message.
   */
  async function fire({ row, retired }: Fired): Promise<void> {
    if (retired) {
      opts.log.error({ code: "schedule_target_unavailable", agent_id: row.agentId, reason: "retired", reminder_id: row.id }, "schedule target unavailable");
      return;
    }
    await deliverAgentMessage(opts.deliver, { fromAgentId: row.agentId, toAgentId: row.agentId, content: row.note, reminder: { title: row.title } });
    await recordActivity(opts.db, { agentId: row.agentId, kind: "reminder", subject: row.title ?? clip(row.note, 60), digest: `fired: ${clip(row.note, NOTE_DIGEST_CHARS)}` });
  }

  async function tick(now = new Date()): Promise<void> {
    if (ticking) {
      return;
    }
    ticking = true;
    // Not awaited: a slow Yaad must not hold back reminders.
    void opts.planAlerts(now).catch((err: unknown) => opts.log.error({ code: "plan_alerts_failed", err }, "plan alerts failed"));
    try {
      await checkDueWatches(opts.watches, now);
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
