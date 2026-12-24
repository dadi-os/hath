/**
 * Push delivery: a `notification` event becomes an alert on every registered phone, and a thread
 * read becomes a silent push that clears it there. The alert carries the agent id and seq, never the
 * text: the phone's notification service extension fetches the message from the box, so the words
 * do not pass through Apple.
 */

import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { pushDevices } from "../db/schema.js";
import type { EventBus, NotificationEvent, RuntimeEvent } from "../runtime/events.js";
import type { RuntimeLog } from "../runtime/engine.js";
import type { ApnsClient, ApnsPush } from "./apns.js";

type Notification = NotificationEvent;
type ThreadRead = Extract<RuntimeEvent, { type: "thread_read" }>;

/** What each alert says when the phone cannot fetch the words. */
const PLACEHOLDER: Record<Notification["kind"], string> = {
  message: "New message",
  agent_error: "An agent stopped on an error",
  route_failed: "A request was not routed",
  plan_soon: "A plan starts soon",
};

/**
 * The alert for a notification: a placeholder the extension replaces and the ids it fetches by. A message is fetched
 * from its thread by agent and seq; the rest by their notification id. The thread is what the OS groups it under.
 */
export function alertPush(notification: Notification): ApnsPush {
  const agentId = "agent_id" in notification ? notification.agent_id : null;
  return {
    type: "alert",
    ...(notification.kind === "plan_soon" ? { collapseId: notification.id } : {}),
    payload: {
      aps: {
        alert: { title: "dadi", body: PLACEHOLDER[notification.kind] },
        "mutable-content": 1,
        "thread-id": agentId ?? notification.kind,
        "interruption-level": "active",
      },
      ...(notification.kind === "message" ? { agent_id: notification.agent_id, seq: notification.seq } : { notification_id: notification.id, kind: notification.kind, ...(agentId === null ? {} : { agent_id: agentId }) }),
    },
  };
}

/** The silent push that tells the app to remove the thread's delivered notifications through `read_seq`. */
export function clearPush(read: ThreadRead): ApnsPush {
  return {
    type: "background",
    payload: { aps: { "content-available": 1 }, clear: { agent_id: read.agent_id, read_seq: read.read_seq } },
  };
}

/** The registered phones: read for each send, and a dead token removed. */
export type PushDeviceStore = {
  list(): Promise<Array<{ token: string; environment: "sandbox" | "production"; name: string }>>;
  remove(token: string): Promise<void>;
};

/** The registered phones in Postgres. */
export function pushDeviceStore(db: Db): PushDeviceStore {
  return {
    list: () => db.select().from(pushDevices),
    remove: async (token) => {
      await db.delete(pushDevices).where(eq(pushDevices.token, token));
    },
  };
}

export type PushNotifierOptions = {
  devices: PushDeviceStore;
  apns: ApnsClient;
  events: EventBus;
  log: RuntimeLog;
  retryAttempts: number;
  backoffMs: readonly number[];
  /** Replaces the wait between retries (tests). */
  sleep?: (ms: number) => Promise<void>;
};

/** Sends Hath's notifications to the registered phones; a failed send is logged with its APNs reason and never reaches the runtime. */
export class PushNotifier {
  private unsubscribe: (() => void) | null = null;
  /** Per agent, the newest message pushed and not yet cleared. A read sends the clearing push only for a thread that has one, because iOS throttles silent pushes. */
  private readonly notified = new Map<string, number>();
  private readonly sleep: (ms: number) => Promise<void>;
  /** Sends in flight, so `settled()` can wait for them. */
  private readonly inFlight = new Set<Promise<void>>();

  constructor(private readonly opts: PushNotifierOptions) {
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  start(): void {
    this.unsubscribe = this.opts.events.subscribe((event) => {
      if (event.type === "notification") {
        if (event.kind === "message") {
          this.notified.set(event.agent_id, Math.max(event.seq, this.notified.get(event.agent_id) ?? 0));
        }
        this.track(this.broadcast(alertPush(event), event.id));
      } else if (event.type === "thread_read" && this.notified.has(event.agent_id)) {
        const newest = this.notified.get(event.agent_id) as number;
        if (event.read_seq >= newest) {
          this.notified.delete(event.agent_id);
        }
        this.track(this.broadcast(clearPush(event), `read:${event.agent_id}:${event.read_seq}`));
      }
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Resolves when every send started so far has finished. */
  async settled(): Promise<void> {
    await Promise.all([...this.inFlight]);
  }

  private track(work: Promise<void>): void {
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work));
  }

  private async broadcast(push: ApnsPush, what: string): Promise<void> {
    let devices;
    try {
      devices = await this.opts.devices.list();
    } catch (err) {
      this.opts.log.error({ code: "push_devices_unreadable", push: what, error: errorText(err) }, "push: cannot read the registered devices");
      return;
    }
    await Promise.all(devices.map((device) => this.sendOne(device.token, device.environment, device.name, push, what)));
  }

  private async sendOne(token: string, environment: "sandbox" | "production", name: string, push: ApnsPush, what: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        const outcome = await this.opts.apns.send(token, environment, push);
        if (outcome.ok) {
          return;
        }
        if (outcome.gone) {
          await this.opts.devices.remove(token);
          this.opts.log.warn({ code: "push_token_gone", device: name, push: what, status: outcome.status, reason: outcome.reason }, "push: token dead, device removed");
          return;
        }
        if (outcome.status < 500 || attempt >= this.opts.retryAttempts) {
          this.opts.log.error({ code: "push_refused", device: name, push: what, status: outcome.status, reason: outcome.reason }, "push: APNs refused the notification");
          return;
        }
      } catch (err) {
        if (attempt >= this.opts.retryAttempts) {
          this.opts.log.error({ code: "push_failed", device: name, push: what, error: errorText(err) }, "push: could not reach APNs");
          return;
        }
      }
      await this.sleep(this.opts.backoffMs[Math.min(attempt, this.opts.backoffMs.length) - 1] ?? 0);
    }
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
