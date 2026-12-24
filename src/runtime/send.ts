/**
 * `send_message`: every agent's way to speak. It delivers a message to Ankur or to an agent. A
 * file travels as a link in its text. Nothing about what is said is refused except an agent
 * message past AGENT_MESSAGE_MAX_CHARS; the other errors are an address that cannot be delivered to.
 */

import { z } from "zod";
import { AGENT_ID_PATTERN, agentIdSchema } from "../agent-id.js";
import { HathError } from "../errors.js";
import { fail, failWithoutAgentIdentity, ok, requireActiveAgent, requireWithinAgentMessageLimit, type ToolContext, type ToolExecResult } from "../tools/shared.js";
import type { DwarTool } from "../types/domain.js";
import { SEND_MESSAGE } from "../types/domain.js";
import { recordActivity, sendRow } from "./activity.js";
import { deliverDeps } from "./async.js";
import { deliverAgentMessage } from "./deliver.js";

const sendInput = z
  .object({
    to: z.string().min(1),
    content: z.string().min(1),
  })
  .strict();

/** Every agent's voice. */
export const sendTool: DwarTool = {
  name: SEND_MESSAGE,
  description:
    'Send a message to Ankur (to: "ankur") or to another agent (to: its kebab-case id). It is delivered when the call returns and wakes the recipient; a reply reaches you as a new message. A file travels as a link in content, [name](file:///absolute/path), never pasted contents. A message to an agent over 4,000 characters is refused: send the long part as a file link. A turn of only sends and steers ends your work by itself, with no yield. Message only to deliver a result, a question only the recipient can answer, or a wall; report to whoever asked you. Carry his words in the message when you hand down work that rests on them.',
  input_schema: {
    type: "object",
    properties: {
      to: { type: "string", description: '"ankur" or a kebab-case agent id' },
      content: { type: "string", description: "The message, exactly as the recipient reads it" },
    },
    required: ["to", "content"],
    additionalProperties: false,
  },
};

/** recipientOf is who `name` addresses: null for Ankur, or an agent id. A string result is why it addresses no one. */
function recipientOf(name: string): { to: string | null } | string {
  if (/^ankur$/i.test(name)) {
    return { to: null };
  }
  if (AGENT_ID_PATTERN.test(name)) {
    return { to: agentIdSchema.parse(name) };
  }
  return 'Not sent: to must be "ankur" or a kebab-case agent id.';
}

/** runSend delivers one message from an agent. */
export async function runSend(ctx: ToolContext, raw: unknown): Promise<ToolExecResult> {
  if (ctx.callerId === null) {
    return failWithoutAgentIdentity();
  }
  const caller = ctx.callerId;
  const input = sendInput.parse(raw);
  const addressed = recipientOf(input.to.trim());
  if (typeof addressed === "string") {
    return fail(addressed);
  }
  const to = addressed.to;
  if (to === caller) {
    return fail("Not sent: you cannot send to yourself.");
  }
  if (to !== null) {
    try {
      await requireActiveAgent(ctx.db, to);
    } catch (err) {
      if (err instanceof HathError && err.statusCode === 404) {
        return fail(`Not sent: no agent is called "${to}". Address the agent that wrote to you by its id (the sender on its message), or "ankur".`);
      }
      throw err;
    }
  }
  requireWithinAgentMessageLimit(to, input.content);
  const row = await deliverAgentMessage(deliverDeps(ctx), { fromAgentId: caller, toAgentId: to, content: input.content });
  await recordActivity(ctx.db, { agentId: caller, ...sendRow(to, input.content) });
  return ok({ to_agent_id: row.toAgentId, content: row.content, seq: row.seq }, { message_id: row.id });
}
