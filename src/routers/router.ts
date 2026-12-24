/**
 * `POST /router` — Ankur speaks to the router, not to an agent. The router runs
 * its loop (see runtime/router.ts) until it yields and returns every message it
 * sent as him, in order. May be empty. `GET /router` says whether it is routing.
 */

import type { FastifyInstance } from "fastify";
import { parse, postRouterBody } from "./schemas.js";

/**
 * Register the router endpoints. A file Ankur sends is a `file://` link in his text; the
 * router hands it on by putting the link in its message. The router routes one utterance at a
 * time: from the moment one is accepted `GET /router` says `routing`, so a device that connects
 * meanwhile shows it, and another `POST /router` is refused with `409 router_busy`; the check and
 * the flag share one synchronous step, so two cannot both pass.
 */
export async function registerRouter(app: FastifyInstance): Promise<void> {
  /** True from acceptance until the finish or failure event goes out, so a read after that event never says routing. */
  let routing = false;

  app.get("/router", async () => ({ routing }));

  app.post("/router", async (request, reply) => {
    const body = parse(postRouterBody, request.body);
    if (routing) {
      return reply.status(409).send({ error: { type: "router_busy", message: "Dadi is busy with another request" } });
    }
    routing = true;
    try {
      app.runtime.events.emit({ type: "router_started", at: new Date().toISOString() });
      const messages = await app.runtime.route(body.content);
      routing = false;
      app.runtime.events.emit({ type: "router_finished", at: new Date().toISOString() });
      return reply.status(201).send({ messages });
    } catch (err) {
      routing = false;
      const message = err instanceof Error ? err.message : String(err);
      app.runtime.events.emit({ type: "router_failed", message, at: new Date().toISOString() });
      throw err;
    }
  });
}
