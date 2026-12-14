import { formatISO } from "date-fns";
import { and, asc, desc, eq, inArray, lt } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agentLogs, agents } from "../db/schema.js";
import { HathError } from "../errors.js";
import type { DwarChatRequest, DwarMessage, DwarProvider, DwarResponseBlock, DwarToolResultBlock } from "../types/domain.js";
import { directoryBlock } from "./directory.js";
import type { TranscriptStore } from "./transcript.js";
import { messageText, messageTokens, type ContextWindow, type Fixed } from "./window.js";
import { agentTools, routerTools } from "./tool-set.js";
import { loadPrompt } from "../prompts.js";

/** What the router knows of itself; an agent's first line is "You are `<id>`." (see composeSystem). */
const ROUTER_IDENTITY =
  "You are the router: Ankur's translator into the org, not an agent. You share his identity (null), so every message you send arrives as his, and root agents are your direct children.";

/** What every call of the agent's work is fitted around: its system and tools, and the directory the system holds (see window.ts Fixed). */
export type AssembledContext = Fixed;

/**
 * hath's system for an identity.
 *
 * An agent's is two cached blocks. The shared block is byte-identical for every agent: the system
 * doctrine (`prompts/system.md`), the agent doctrine (`prompts/agent.md`), then the agent directory
 * (every active agent, the reader included, sorted by id, see directory.ts). The agent's own block
 * follows: "You are `<id>`." and its charter (the stored prompt). Nothing in the shared block
 * depends on who reads it, so one cache entry serves all agents after the tools.
 *
 * The router's is one string: `system.md`, `router.md`, its identity line, the directory.
 * Returns the system with the directory text it holds.
 */
async function composeSystem(
  db: Db,
  serviceRoot: string,
  /** Null is the router. */
  agentId: string | null,
): Promise<{ system: DwarChatRequest["system"]; directory: string }> {
  let charter: string;
  if (agentId === null) {
    charter = loadPrompt(serviceRoot, "router.md");
  } else {
    const agentRows = await db.select().from(agents).where(eq(agents.id, agentId));
    const agent = agentRows[0];
    if (!agent) {
      throw new HathError(404, "not_found", `agent ${agentId} not found`);
    }
    charter = agent.systemPrompt;
  }

  const directory = directoryBlock(
    await db
      .select({ id: agents.id, description: agents.description, systemPrompt: agents.systemPrompt })
      .from(agents)
      .where(eq(agents.active, true))
      .orderBy(asc(agents.id)),
  );

  if (agentId === null) {
    return { system: [loadPrompt(serviceRoot, "system.md"), charter, ROUTER_IDENTITY, directory].join("\n\n"), directory };
  }
  return {
    system: [
      { type: "text", text: [loadPrompt(serviceRoot, "system.md"), loadPrompt(serviceRoot, "agent.md"), directory].join("\n\n"), cache: true },
      { type: "text", text: `You are \`${agentId}\`.\n\n${charter}`, cache: true },
    ],
    directory,
  };
}

/** An agent's system and tools, read fresh for each call: a charter change shows on its next step, a directory change at its next rewrite (see window.ts fit). */
export async function assembleContext(opts: { db: Db; agentId: string; serviceRoot: string }): Promise<AssembledContext> {
  return { ...(await composeSystem(opts.db, opts.serviceRoot, opts.agentId)), tools: agentTools() };
}

/**
 * The router's system and tools. The router is ephemeral: it sees its system and one utterance
 * (see routerUtterance), never an earlier request, a message sent as Ankur, or a reply to him. The
 * org's current state reaches it only through the system and its tools.
 */
export async function assembleRouterContext(opts: { db: Db; serviceRoot: string }): Promise<AssembledContext> {
  return { ...(await composeSystem(opts.db, opts.serviceRoot, null)), tools: routerTools() };
}

/** routerUtterance is what Ankur said to the router as it reads it. */
export function routerUtterance(utterance: string): string {
  return `[From: Ankur · ${formatISO(new Date())}]\n${utterance}`;
}

/** The result a step loaded from the log shows for a call whose result was never recorded. */
export const NO_RESULT = "[no result] hath stopped before this call returned, so it may or may not have taken effect.";

/** How many log rows loadWindow reads at a time. */
const LOAD_PAGE_ROWS = 500;

/**
 * loadWindow fills an agent's window from what the log and the transcript hold, when it first runs
 * in this process or when its cache went cold (see ContextWindow.needsLoad): its steps, newest
 * first until they pass `budgetTokens` (each a logged model turn that called a tool, with its
 * logged results; a call with none shows NO_RESULT), then the messages addressed to it from the
 * oldest loaded step on (all of them when every step loaded), in time order. Cancelled calls and
 * turns that called no tool are not steps. A reload takes messages only through those the window
 * already folded in; newer ones join as arrivals, so the pass reads them as new.
 */
export async function loadWindow(db: Db, transcript: TranscriptStore, window: ContextWindow, agentId: string, budgetTokens: number): Promise<void> {
  const steps: { at: Date; turn: DwarMessage; results: DwarToolResultBlock[] }[] = [];
  const results = new Map<string, DwarToolResultBlock>();
  let tokens = 0;
  let before: Date | undefined;
  let olderExist = false;
  paging: for (;;) {
    const rows = await db
      .select({ event: agentLogs.event, payload: agentLogs.payload, createdAt: agentLogs.createdAt })
      .from(agentLogs)
      .where(and(eq(agentLogs.agentId, agentId), inArray(agentLogs.event, ["response", "tool_result"]), before === undefined ? undefined : lt(agentLogs.createdAt, before)))
      .orderBy(desc(agentLogs.createdAt), desc(agentLogs.id))
      .limit(LOAD_PAGE_ROWS);
    for (const row of rows) {
      const payload = row.payload as Record<string, unknown>;
      if (row.event === "tool_result") {
        const id = String(payload.tool_use_id);
        results.set(id, { type: "tool_result", tool_use_id: id, content: typeof payload.content === "string" ? payload.content : JSON.stringify(payload.content ?? ""), is_error: payload.is_error === true });
        continue;
      }
      const content = Array.isArray(payload.content) ? (payload.content as DwarResponseBlock[]) : [];
      const uses = content.filter((block) => block.type === "tool_use");
      if (payload.aborted === true || uses.length === 0) {
        continue;
      }
      const turn: DwarMessage = { role: "assistant", content, ...(typeof payload.provider === "string" ? { provider: payload.provider as DwarProvider } : {}) };
      const step = {
        at: row.createdAt,
        turn,
        results: uses.map((use) => results.get(use.id) ?? { type: "tool_result" as const, tool_use_id: use.id, content: NO_RESULT, is_error: true }),
      };
      tokens += messageTokens(turn) + messageTokens({ role: "user", content: step.results });
      if (tokens > budgetTokens && steps.length > 0) {
        olderExist = true;
        break paging;
      }
      steps.unshift(step);
    }
    if (rows.length < LOAD_PAGE_ROWS) {
      break;
    }
    before = rows.at(-1)!.createdAt;
  }
  const inbound = transcript.inboundAfter(agentId, 0).filter((row) => !window.loaded || row.seq <= window.throughSeq);
  const from = olderExist ? steps[0]!.at : undefined;
  const messages = inbound.filter((row) => from === undefined || row.createdAt >= from).map((row) => ({ at: row.createdAt, text: messageText(row) }));
  window.load({ messages, steps }, olderExist || messages.length < inbound.length, inbound.at(-1)?.seq ?? 0);
}

/** arrivalsSince is every message addressed to the agent after `afterSeq`, as it reads them, and the newest seq among them. */
export function arrivalsSince(transcript: TranscriptStore, agentId: string, afterSeq: number): { texts: string[]; throughSeq: number } {
  const fresh = transcript.inboundAfter(agentId, afterSeq);
  return { texts: fresh.map((row) => messageText(row)), throughSeq: fresh.at(-1)?.seq ?? afterSeq };
}
