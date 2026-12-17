/**
 * Agent self-management: `manage_agent` retires an agent or reactivates
 * a retired child, and `modify_agent_prompt` edits a prompt in place. Every
 * agent can change itself and its direct children; only a parent can reactivate
 * a retired child. Not the router's — the router hands work
 * off; agents reshape themselves.
 */

import { eq } from "drizzle-orm";
import { z } from "zod";
import { agents } from "../db/schema.js";
import { HathError } from "../errors.js";
import { agentIdSchema } from "../agent-id.js";
import { AGENT_ICON_GUIDANCE, agentIconInputSchema, agentIconSchema } from "../agent-icon.js";
import {
  fail,
  failWithoutAgentIdentity,
  ok,
  requireAgent,
  type ToolContext,
  type ToolExecResult,
} from "../tools/shared.js";
import type { DwarTool } from "../types/domain.js";
import { MANAGE_AGENT, MODIFY_AGENT_PROMPT } from "../types/domain.js";
import { removeAgentWorkspace } from "./agent-workspaces.js";
import { descriptionSchema } from "./directory.js";

const manageAgentInput = z
  .object({
    agent_id: agentIdSchema,
    retired: z.boolean(),
  })
  .strict();

const modifyAgentPromptInput = z
  .object({
    agent_id: agentIdSchema,
    edits: z
      .array(
        z
          .object({
            old_string: z.string().min(1),
            new_string: z.string(),
          })
          .strict(),
      )
      .min(1)
      .optional(),
    description: descriptionSchema.optional(),
    icon: agentIconSchema.optional(),
  })
  .strict()
  .refine((input) => input.edits !== undefined || input.description !== undefined || input.icon !== undefined, {
    message: "pass edits, description, icon, or any of them together",
  });

/** Retire the caller or a direct child, or reactivate a retired direct child. */
export const manageAgentTool: DwarTool = {
  name: MANAGE_AGENT,
  description:
    "Retire yourself when your situation is over, or a direct child whose work is final (submitted, skipped, dropped, or the project finished); a parked child that waits on an answer stays active. retired true retires the agent: it stops running and cannot be messaged or changed, and the browser workspace Nas keeps for it is deleted with its sign-ins (a reactivated agent starts with a fresh one). Never retire an agent to stop or control it: stopping is a message or stop_task. retired false reactivates a retired direct child with its prompt, tools and history intact, only to finish unfinished work; only its parent can. The prompt is untouched either way — change it with modify_agent_prompt.",
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      agent_id: {
        type: "string",
        description: "Your own id or a direct child's; immutable kebab-case",
      },
      retired: {
        type: "boolean",
        description: "true retires the agent; false reactivates a retired direct child",
      },
    },
    required: ["agent_id", "retired"],
  },
};

/** Edit the caller's or a direct child's system prompt by exact-match replacement. */
export const modifyAgentPromptTool: DwarTool = {
  name: MODIFY_AGENT_PROMPT,
  description:
    "Edit your own system prompt or a direct child's, and/or set its directory description or icon. Use it when your job itself changes (new responsibilities, a different way of working, something to stop) so the change outlives this run. Each edit replaces exactly one occurrence of old_string with new_string; edits apply in order, each against the prompt the previous one left. If any old_string matches zero or many times nothing is saved and the error gives the count: widen or narrow it and retry. To add a section, anchor on nearby text and repeat it in new_string; to delete, pass an empty new_string. Read a child's prompt with get_agent; your own is in your system prompt. The change takes effect from the agent's next step.",
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      agent_id: {
        type: "string",
        description: "Your own id or a direct child's; immutable kebab-case",
      },
      edits: {
        type: "array",
        minItems: 1,
        description: "Exact replacements, applied in order",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            old_string: { type: "string", description: "Exact prompt text that must occur once" },
            new_string: { type: "string", description: "Replacement text" },
          },
          required: ["old_string", "new_string"],
        },
      },
      description: {
        type: "string",
        description: "The agent's directory entry, replacing the old one, in the Owns / Ask for / Not for form spawn_agent describes (at most 400 characters)",
      },
      icon: agentIconInputSchema(`The agent's icon, replacing the old one; change it only when its domain changes. ${AGENT_ICON_GUIDANCE}`),
    },
    required: ["agent_id"],
  },
};

/**
 * requireManagedAgent loads the agent a self-management tool names: the caller
 * itself or a direct child (else `403 forbidden`), active unless `reactivating`
 * — a parent bringing a retired child back (else `409 retired`).
 */
async function requireManagedAgent(
  ctx: ToolContext,
  callerId: string,
  tool: string,
  agentId: string,
  reactivating: boolean,
) {
  const target = await requireAgent(ctx.db, agentId);
  if (target.id !== callerId && target.parentAgentId !== callerId) {
    throw new HathError(403, "forbidden", `${tool} is limited to yourself or your direct children`);
  }
  if (!target.active && !(reactivating && target.parentAgentId === callerId)) {
    throw new HathError(
      409,
      "retired",
      `agent ${target.id} is retired; only its parent can reactivate it, with manage_agent retired false`,
    );
  }
  return target;
}

/**
 * runManageAgent retires or reactivates an agent for an agent caller, limited to
 * itself and its direct children.
 */
export async function runManageAgent(ctx: ToolContext, raw: unknown): Promise<ToolExecResult> {
  if (ctx.callerId === null) {
    return failWithoutAgentIdentity();
  }
  const parsed = manageAgentInput.parse(raw);
  const target = await requireManagedAgent(
    ctx,
    ctx.callerId,
    MANAGE_AGENT,
    parsed.agent_id,
    !parsed.retired,
  );
  const now = new Date();
  await ctx.db
    .update(agents)
    .set({ active: !parsed.retired, updatedAt: now })
    .where(eq(agents.id, target.id));

  ctx.events.emit({
    type: "agent_modified",
    agent_id: target.id,
    name: target.id,
    active: !parsed.retired,
    icon: target.icon,
    at: now.toISOString(),
  });

  if (parsed.retired) {
    ctx.background(removeAgentWorkspace(ctx, target.id));
  }

  return ok({ agent_id: target.id, retired: parsed.retired });
}

/**
 * runModifyAgentPrompt applies exact-match edits to an active agent's prompt for
 * an agent caller, limited to itself and its direct children. Every edit must
 * match exactly once or nothing is saved.
 */
export async function runModifyAgentPrompt(
  ctx: ToolContext,
  raw: unknown,
): Promise<ToolExecResult> {
  if (ctx.callerId === null) {
    return failWithoutAgentIdentity();
  }
  const parsed = modifyAgentPromptInput.parse(raw);
  const target = await requireManagedAgent(
    ctx,
    ctx.callerId,
    MODIFY_AGENT_PROMPT,
    parsed.agent_id,
    false,
  );
  const oldPrompt = target.systemPrompt;
  let newPrompt = oldPrompt;
  const edits = parsed.edits ?? [];
  for (const [index, edit] of edits.entries()) {
    const matches = newPrompt.split(edit.old_string).length - 1;
    if (matches !== 1) {
      return fail(
        `edit ${index + 1}: expected exactly 1 match of old_string, got ${matches}; nothing was saved`,
      );
    }
    newPrompt = newPrompt.replace(edit.old_string, () => edit.new_string);
  }
  if (newPrompt.trim() === "") {
    return fail("edits would leave the system prompt empty; nothing was saved");
  }
  const now = new Date();
  await ctx.db
    .update(agents)
    .set({
      systemPrompt: newPrompt,
      ...(parsed.description !== undefined ? { description: parsed.description } : {}),
      ...(parsed.icon !== undefined ? { icon: parsed.icon } : {}),
      updatedAt: now,
    })
    .where(eq(agents.id, target.id));

  ctx.events.emit({
    type: "agent_modified",
    agent_id: target.id,
    name: target.id,
    active: target.active,
    icon: parsed.icon ?? target.icon,
    at: now.toISOString(),
  });

  return ok(
    {
      agent_id: target.id,
      edits_applied: edits.length,
      ...(parsed.description !== undefined ? { description: parsed.description } : {}),
      ...(parsed.icon !== undefined ? { icon: parsed.icon } : {}),
    },
    {
      old_system_prompt: oldPrompt,
      new_system_prompt: newPrompt,
      ...(parsed.description !== undefined ? { old_description: target.description, new_description: parsed.description } : {}),
      ...(parsed.icon !== undefined ? { old_icon: target.icon, new_icon: parsed.icon } : {}),
    },
  );
}
