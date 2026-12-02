/** Reminder routes for the apps: an agent's reminders, and Ankur's hand cancel. */

import { asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { reminders } from "../db/schema.js";
import { HathError } from "../errors.js";
import { requireAgent } from "../runtime/tools.js";
import { toReminderRecord } from "../serialize.js";
import { idParam, parse, scheduleIdParam } from "./schemas.js";

/**
 * Register GET /agents/:id/reminders (the agent's reminders, next run first) and DELETE
 * /reminders/:id. Deleting acts as Ankur, so it may remove any agent's reminder.
 */
export async function registerSchedules(app: FastifyInstance): Promise<void> {
  app.get("/agents/:id/reminders", async (request) => {
    const { id } = parse(idParam, request.params);
    await requireAgent(app.db, id);
    const rows = await app.db.select().from(reminders).where(eq(reminders.agentId, id)).orderBy(asc(reminders.nextRunAt));
    return { reminders: rows.map(toReminderRecord) };
  });

  app.delete("/reminders/:id", async (request) => {
    const { id } = parse(scheduleIdParam, request.params);
    const rows = await app.db.delete(reminders).where(eq(reminders.id, id)).returning({ id: reminders.id });
    if (rows.length === 0) {
      throw new HathError(404, "not_found", `reminder ${id} not found`);
    }
    app.runtime.events.emit({ type: "schedules_changed", at: new Date().toISOString() });
    return { cancelled: true, reminder_id: id };
  });
}
