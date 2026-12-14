import type { DwarTool } from "../types/domain.js";
import { GET_AGENT, LIST_AGENTS, READ_FILE, RECALL_MEMORY, SPAWN_AGENT } from "../types/domain.js";
import { allTools, findTool } from "../tools/registry.js";
import { SETTLED_RESULT_MAX_CHARS } from "./window.js";
import { asDwarTool, type ToolDefinition } from "../tools/types.js";
import { ingestMemoryTool, recallMemoryTool } from "./memory.js";
import { manageAgentTool, modifyAgentPromptTool } from "./modify.js";
import { routerSendMessageTool } from "./router.js";
import { sendTool } from "./send.js";
import { listAgentsTool, yieldTool } from "./tools.js";

/** The registry tools the router holds. */
const ROUTER_REGISTRY_TOOLS = [READ_FILE, GET_AGENT, "get_logs", "get_messages", SPAWN_AGENT] as const;

/** The registry tool an agent may call under this name, or undefined when it holds none. */
export function agentRegistryTool(name: string): ToolDefinition | undefined {
  return findTool(name);
}

/** The registry tools the router holds. */
function routerRegistryTools(): ToolDefinition[] {
  return ROUTER_REGISTRY_TOOLS.map((name) => {
    const tool = findTool(name);
    if (!tool) {
      throw new Error(`the router names ${name}, which is not in the registry`);
    }
    return tool;
  });
}

/** The registry tool the router may call under this name, or undefined when it holds none. */
export function routerRegistryTool(name: string): ToolDefinition | undefined {
  return routerRegistryTools().find((tool) => tool.name === name);
}

/**
 * agentTools is every tool an agent holds, and the only place that says which: the registry
 * tools and send_message, list_agents, the memory tools, the agent-management tools and
 * yield. Every agent holds the same tools, whatever its id.
 */
export function agentTools(): DwarTool[] {
  return [
    ...allTools().map(asDwarTool),
    sendTool,
    listAgentsTool,
    recallMemoryTool,
    ingestMemoryTool,
    manageAgentTool,
    modifyAgentPromptTool,
    yieldTool,
  ];
}

/** routerTools is every tool the router holds. */
export function routerTools(): DwarTool[] {
  return [routerSendMessageTool, listAgentsTool, recallMemoryTool, ...routerRegistryTools().map(asDwarTool), yieldTool];
}

/** What the tools defined outside the registry keep of a result once settled: a listing is stale when its work ends, and a recall is stored fact that one more recall reaches. */
const RUNTIME_SETTLED_RESULT_CHARS: Record<string, number> = { [LIST_AGENTS]: 1_500, [RECALL_MEMORY]: 6_000 };

/** settledResultChars is how many characters of a result of tool `name` stay in view once compacted: what its definition declares, else SETTLED_RESULT_MAX_CHARS. */
export function settledResultChars(name: string): number {
  return findTool(name)?.settledResultChars ?? RUNTIME_SETTLED_RESULT_CHARS[name] ?? SETTLED_RESULT_MAX_CHARS;
}
