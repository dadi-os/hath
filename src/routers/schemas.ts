/** Request body / param zod schemas and parse helpers for HTTP routes. */

import { z, type ZodError } from "zod";
import { agentIdSchema } from "../agent-id.js";
import { HathError } from "../errors.js";

/** Parse with zod; map failures to `422 invalid_request`. */
export function parse<S extends z.ZodTypeAny>(schema: S, data: unknown): z.output<S> {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new HathError(422, "invalid_request", formatZod(parsed.error));
  }
  return parsed.data;
}

/** Flatten zod issues into a single semicolon-joined message. */
export function formatZod(error: ZodError): string {
  return error.issues
    .map((issue) => {
      const loc = issue.path.join(".");
      return loc ? `${loc}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

export const postRouterBody = z.object({ content: z.string().trim().min(1) }).strict();

export const postMessageBody = z.object({ to_agent_id: agentIdSchema, content: z.string().trim().min(1) }).strict();

export const idParam = z.object({ id: agentIdSchema }).strict();

/** Body of `POST /agents/:id/read`: the last message Ankur has read in that thread. */
export const threadReadBody = z.object({ seq: z.number().int().positive() }).strict();

/** Path params for one reminder, addressed by its uuid. */
export const scheduleIdParam = z.object({ id: z.string().uuid() }).strict();

/** An agent's or every agent's logs: the newest `limit` rows, optionally of one event. */
export const logsQuery = z
  .object({
    event: z.enum(["response", "tool_result"]).optional(),
    limit: z.coerce.number().int().positive().max(200).optional(),
  })
  .strict();

/** BRIDGE: removed once both apps read /thread (see tracked cleanup). Path params for one of an agent's runs. */
export const runParam = z.object({ id: agentIdSchema, run_id: z.string().uuid() }).strict();

/** Path params for one of an agent's log rows. */
export const logParam = z.object({ id: agentIdSchema, log_id: z.string().uuid() }).strict();

/** The `task/<kind>/<id>` address of a helper task, as `GET /agents` lists it. */
export const sessionParam = z
  .object({ id: agentIdSchema, task_id: z.string().regex(/^task\/(browser|terminal)\/[^/]+$/, "expected task/<browser|terminal>/<id>") })
  .strict();

/** Query of `GET /agents/:id/sessions/:task_id/log`: entries after `after_seq` (default 0), at most `limit` (default 200, max 1000). */
export const sessionLogQuery = z
  .object({
    after_seq: z.coerce.number().int().nonnegative().default(0),
    limit: z.coerce.number().int().positive().max(1000).default(200),
  })
  .strict();

/** BRIDGE: removed once both apps read /thread (see tracked cleanup). Query of `GET /agents/:id/runs`: a page size and the keyset cursor `(before_started_at, before_id)`, given together. */
export const runsQuery = z
  .object({
    limit: z.coerce.number().int().positive().max(100).default(20),
    before_started_at: z.string().datetime({ offset: true }).optional(),
    before_id: z.string().uuid().optional(),
  })
  .strict()
  .refine((query) => (query.before_started_at === undefined) === (query.before_id === undefined), {
    message: "before_started_at and before_id go together",
    path: ["before_id"],
  });

/** Query of `GET /agents/:id/thread`: a page of `limit` thread messages (default 30, max 100) before the cursor `before`. */
export const threadQuery = z
  .object({
    limit: z.coerce.number().int().positive().max(100).default(30),
    before: z.string().optional(),
  })
  .strict();

/** Query of `GET /agents/:id/work/:work_id`: the newest `limit` entries (default 100, max 500) before ord `before`. */
export const workQuery = z
  .object({
    limit: z.coerce.number().int().positive().max(500).default(100),
    before: z.string().optional(),
  })
  .strict();

/** Path params for one of an agent's work blocks; the id is checked by `loadWorkPage`. */
export const workParam = z.object({ id: agentIdSchema, work_id: z.string().min(1) }).strict();

/**
 * parseCursor reads a `before` cursor: a whole number, at least `min`, or `422 invalid_cursor`.
 * Undefined stays undefined.
 */
export function parseCursor(value: string | undefined, min: number): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const cursor = /^[0-9]{1,15}$/.test(value) ? Number(value) : Number.NaN;
  if (!(cursor >= min)) {
    throw new HathError(422, "invalid_cursor", `before: ${JSON.stringify(value)} is not a cursor Hath gave`);
  }
  return cursor;
}

export const agentMessagesQuery = z
  .object({
    since_seq: z.coerce.number().int().nonnegative().optional(),
    limit: z.coerce.number().int().positive().max(500).default(200),
  })
  .strict();
