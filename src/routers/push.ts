/** Push device registration: the iPhone app registers its APNs token here and removes it on forget. */

import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pushDevices } from "../db/schema.js";
import { parse } from "./schemas.js";

const token = z.string().regex(/^[0-9a-fA-F]{32,200}$/, "token must be the hex APNs device token");

const registerBody = z
  .object({
    token,
    environment: z.enum(["sandbox", "production"]),
    name: z.string().trim().min(1).max(100),
  })
  .strict();

const tokenParam = z.object({ token }).strict();

export async function registerPush(app: FastifyInstance): Promise<void> {
  /** Register or refresh a device token. `push` says whether Hath is set up to send to it. */
  app.post("/push/devices", async (request) => {
    const body = parse(registerBody, request.body);
    const normalized = body.token.toLowerCase();
    await app.db
      .insert(pushDevices)
      .values({ token: normalized, environment: body.environment, name: body.name })
      .onConflictDoUpdate({
        target: pushDevices.token,
        set: { environment: body.environment, name: body.name, seenAt: new Date() },
      });
    request.log.info({ code: "push_device_registered", device: body.name, environment: body.environment }, "push device registered");
    return { registered: true, push: app.config.env.apns ? "on" : "off" };
  });

  /** Forget a device token, as the app does when the device is forgotten. Idempotent. */
  app.delete("/push/devices/:token", async (request) => {
    const params = parse(tokenParam, request.params);
    await app.db.delete(pushDevices).where(eq(pushDevices.token, params.token.toLowerCase()));
    return { removed: true };
  });
}
