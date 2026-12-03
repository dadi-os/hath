/**
 * `POST /router` — Ankur speaks to the router, not to an agent. The router runs
 * its loop (see runtime/router.ts) until it yields and returns every message it
 * sent as him, in order. May be empty. `GET /router` lists the requests in flight.
 */

import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { RouterRequest } from "../types/domain.js";
import { parse, postRouterBody } from "./schemas.js";

/**
 * Register the router endpoints. A file Ankur sends is a `box://` link in his text; the
 * router hands it on by putting the link in its message. A request is in flight from the moment
 * it is accepted, so a device that connects meanwhile reads it from `GET /router`. While
 * one is in flight, another `POST /router` is refused with `409 router_busy`; the
 * check and the registration share one synchronous step, so two requests cannot both pass.
 */
export async function registerRouter(app: FastifyInstance): Promise<void> {
  /** The ISO start time of each request in flight, by request id; a request leaves before its finish event goes out, so a read after that event never lists it. */
  const running = new Map<string, string>();

  app.get("/router", async () => ({
    running: [...running].map(([request_id, at]): RouterRequest => ({ request_id, at })),
  }));

  app.post("/router", async (request, reply) => {
    const body = parse(postRouterBody, request.body);
    const active = running.entries().next().value;
    if (active !== undefined) {
      const [activeId, activeAt] = active;
      return reply.status(409).send({
        error: { type: "router_busy", message: "Dadi is busy with another request", request_id: activeId, at: activeAt },
      });
    }
    const requestId = randomUUID();
    const startedAt = new Date().toISOString();
    running.set(requestId, startedAt);
    try {
      app.runtime.events.emit({ type: "router_started", request_id: requestId, at: startedAt });
      const messages = await app.runtime.route(body.content);
      running.delete(requestId);
      app.runtime.events.emit({ type: "router_finished", request_id: requestId, at: new Date().toISOString() });
      return reply.status(201).send({ messages });
    } catch (err) {
      running.delete(requestId);
      const message = err instanceof Error ? err.message : String(err);
      app.runtime.events.emit({ type: "router_failed", request_id: requestId, message, at: new Date().toISOString() });
      throw err;
    }
  });
}
