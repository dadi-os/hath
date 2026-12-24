/** Mount message, router, agent, schedule, and SSE event routes. */

import type { FastifyInstance } from "fastify";
import { registerAgents } from "./agents.js";
import { registerRouter } from "./router.js";
import { registerEvents } from "./events.js";
import { registerDevices } from "./devices.js";
import { registerMessages } from "./messages.js";
import { registerNotifications } from "./notifications.js";
import { registerPush } from "./push.js";
import { registerSchedules } from "./schedules.js";

export async function registerV1(app: FastifyInstance): Promise<void> {
  await registerRouter(app);
  await registerMessages(app);
  await registerAgents(app);
  await registerSchedules(app);
  await registerEvents(app);
  await registerDevices(app);
  await registerPush(app);
  await registerNotifications(app);
}
