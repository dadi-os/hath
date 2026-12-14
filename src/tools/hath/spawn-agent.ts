import { z } from "zod";
import { agents } from "../../db/schema.js";
import { agentIdSchema } from "../../agent-id.js";
import { AGENT_ICON_GUIDANCE, agentIconInputSchema, agentIconSchema } from "../../agent-icon.js";
import { DESCRIPTION_TEMPLATE, descriptionSchema } from "../../runtime/directory.js";
import { defineTool } from "../types.js";
import { ok, fail, requireAgent, isUniqueViolation } from "../shared.js";

const input = z.object({
  id: agentIdSchema,
  system_prompt: z.string().min(1),
  icon: agentIconSchema,
  description: descriptionSchema.optional(),
});

/** Create a child of the caller, or a root when the caller is the router. */
export const spawnAgent = defineTool({
  name: "spawn_agent",
  description:
    "Create a new agent as your child (as the router, a root agent) with an id, a charter, an icon and, for a standing agent, a directory description. A worker (one bounded outcome, such as one application) takes no description; its parent retires it when its outcome is final. It holds the tools every agent holds. Returns { agent_id }; fails if the id is taken.",
  input,
  inputSchema: {
    type: "object",
    properties: {
      id: {
        type: "string",
        description:
          "Immutable kebab-case id (lowercase letters, digits, single hyphens), such as finance-specialist: the area it owns, not the task at hand. Other agents address it by this.",
      },
      system_prompt: {
        type: "string",
        description:
          "The child's charter: its purpose, what it owns, and who it works for and with.",
      },
      icon: agentIconInputSchema(`The child's icon. ${AGENT_ICON_GUIDANCE}`),
      description: {
        type: "string",
        description: `The child's directory entry, which every agent sees; every standing agent has one. ${DESCRIPTION_TEMPLATE}`,
      },
    },
    required: ["id", "system_prompt", "icon"],
  },
  async handler(ctx, parsed) {
    if (ctx.callerId !== null) {
      await requireAgent(ctx.db, ctx.callerId);
    }
    try {
      await ctx.db.insert(agents).values({
        id: parsed.id,
        systemPrompt: parsed.system_prompt,
        description: parsed.description ?? null,
        icon: parsed.icon,
        parentAgentId: ctx.callerId,
        active: true,
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        return fail(`an agent with id ${parsed.id} already exists`);
      }
      throw err;
    }
    ctx.events.emit({
      type: "agent_spawned",
      agent_id: parsed.id,
      parent_agent_id: ctx.callerId,
      name: parsed.id,
      icon: parsed.icon,
      at: new Date().toISOString(),
    });
    return ok({ agent_id: parsed.id });
  },
});
