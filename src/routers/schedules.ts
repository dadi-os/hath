/** Reminder routes for the apps: an agent's reminders, and Ankur's hand cancel. */

import { asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { reminders } from "../db/schema.js";
import { HathError } from "../errors.js";
import { requireAgent } from "../runtime/tools.js";
import { toLegacyReminderRecord, toReminderRecord, toRoutineRecord } from "../serialize.js";
import { idParam, parse, scheduleIdParam } from "./schemas.js";

/**
 * Register GET /agents/:id/reminders (one list, next run first) and DELETE /reminders/:id, plus the
 * DEPRECATED compat routes the apps built before unification call: GET /agents/:id/routines
 * (`{routines, reminders}` derived from the one table) and DELETE /routines/:id (the same id
 * space). Remove the compat routes once Thaali and Khisso read /agents/:id/reminders and both
 * have shipped. Deleting acts as Ankur, so it may remove any agent's reminder.
 */
export async function registerSchedules(app: FastifyInstance): Promise<void> {
  async function agentReminders(id: string) {
    await requireAgent(app.db, id);
    return app.db.select().from(reminders).where(eq(reminders.agentId, id)).orderBy(asc(reminders.nextRunAt));
  }

  async function cancel(id: string): Promise<boolean> {
    const rows = await app.db.delete(reminders).where(eq(reminders.id, id)).returning({ id: reminders.id });
    if (rows.length > 0) {
      app.runtime.events.emit({ type: "schedules_changed", at: new Date().toISOString() });
    }
    return rows.length > 0;
  }

  app.get("/agents/:id/reminders", async (request) => {
    const { id } = parse(idParam, request.params);
    return { reminders: (await agentReminders(id)).map(toReminderRecord) };
  });

  app.delete("/reminders/:id", async (request) => {
    const { id } = parse(scheduleIdParam, request.params);
    if (!(await cancel(id))) {
      throw new HathError(404, "not_found", `reminder ${id} not found`);
    }
    return { cancelled: true, reminder_id: id };
  });

  /** DEPRECATED compat for the apps built before unification; see above. */
  app.get("/agents/:id/routines", async (request) => {
    const { id } = parse(idParam, request.params);
    const rows = await agentReminders(id);
    return {
      routines: rows.filter((row) => row.recurrence !== null).map(toRoutineRecord),
      reminders: rows.filter((row) => row.recurrence === null).map(toLegacyReminderRecord),
    };
  });

  /** DEPRECATED compat for the apps built before unification; see above. */
  app.delete("/routines/:id", async (request) => {
    const { id } = parse(scheduleIdParam, request.params);
    if (!(await cancel(id))) {
      throw new HathError(404, "not_found", `routine ${id} not found`);
    }
    return { cancelled: true, routine_id: id };
  });
}
