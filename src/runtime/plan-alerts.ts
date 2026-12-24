/**
 * The plan heads-up: ten minutes before a timed plan Ankur has not declined, hath emits `plan_soon`, which is a
 * notification (see notifications.ts). Hath does it, not an app, so it reaches the iPhone with nothing open.
 */

import type { YaadClient } from "../yaad/client.js";
import type { EventBus } from "./events.js";

/** How long before a plan starts its heads-up goes out. */
export const PLAN_LEAD_MS = 10 * 60_000;
/** How often Yaad is asked what is about to start. */
export const PLAN_CHECK_MS = 60_000;
/** A plan this long is a span of days, not something to be on time for. */
const DAY_MS = 24 * 60 * 60_000;

type Log = { warn: (obj: unknown, msg?: string) => void };

/**
 * Returns the check the scheduler runs each tick. A plan is announced once per start time, so a moved plan is announced
 * again. After a restart one already announced may go out again; its id is the same, so devices show it once.
 */
export function createPlanAlerts(opts: { yaad: Pick<YaadClient, "plans">; events: EventBus; log: Log }): (now: Date) => Promise<void> {
  /** Announced plan starts, by key, to the start time, so past ones can be forgotten. */
  const announced = new Map<string, number>();
  let checkedAt: number | undefined;
  let failing = false;

  return async (now) => {
    const time = now.getTime();
    if (checkedAt !== undefined && time - checkedAt < PLAN_CHECK_MS) {
      return;
    }
    checkedAt = time;
    let items;
    try {
      items = await opts.yaad.plans({ from: now.toISOString(), to: new Date(time + PLAN_LEAD_MS + 1000).toISOString() });
      failing = false;
    } catch (err) {
      if (!failing) {
        failing = true;
        opts.log.warn({ code: "plan_alerts_unreadable", err }, "cannot read upcoming plans");
      }
      return;
    }
    for (const [key, start] of announced) {
      if (start < time) {
        announced.delete(key);
      }
    }
    for (const plan of items) {
      const start = Date.parse(plan.start_at);
      const lead = start - time;
      const spansDays = plan.end_at !== null && Date.parse(plan.end_at) - start >= DAY_MS;
      const key = `${plan.id}:${plan.start_at}`;
      if (plan.rsvp === "no" || plan.all_day || spansDays || lead <= 0 || lead > PLAN_LEAD_MS || announced.has(key)) {
        continue;
      }
      announced.set(key, start);
      opts.events.emit({ type: "plan_soon", plan_id: plan.id, title: plan.title, place: plan.place?.title ?? null, starts_at: plan.start_at, at: now.toISOString() });
    }
  };
}
