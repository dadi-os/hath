/** `GET /notifications/:id` — the words of a pushed notification that is not a message, which the push itself never carries. */

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { HathError } from "../errors.js";
import { parse } from "./schemas.js";

const idParam = z.object({ id: z.string().min(1).max(200) }).strict();

export async function registerNotifications(app: FastifyInstance): Promise<void> {
  app.get("/notifications/:id", async (request) => {
    const { id } = parse(idParam, request.params);
    const notification = app.runtime.notifications.find(id);
    if (!notification) {
      throw new HathError(404, "notification_gone", "That notification is no longer held");
    }
    return notification;
  });
}
