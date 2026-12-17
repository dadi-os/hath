/**
 * Agent browser workspaces follow their agent. Nas keeps one per agent that has browsed (sign-ins
 * live in it) and never calls hath, so hath tells it when an agent goes: at once when an agent is
 * retired, and at start for any workspace whose agent no longer exists or is retired.
 */

import type { Db } from "../db/client.js";
import { agents } from "../db/schema.js";
import type { NasClient } from "../nas/client.js";
import type { RuntimeLog } from "./engine.js";

/** removeAgentWorkspace asks Nas to delete the agent's workspace; a failure is logged and left for the next start's reconcile. */
export async function removeAgentWorkspace(deps: { nas: NasClient; log: RuntimeLog }, agentId: string): Promise<void> {
  try {
    const out = await deps.nas.removeAgentWorkspace(agentId);
    deps.log.info(
      { code: "agent_workspace_removed", agent_id: agentId, removed: out.removed, workspace_id: out.workspace_id },
      "agent workspace removed from Nas",
    );
  } catch (err) {
    deps.log.error(
      { err, code: "agent_workspace_remove_failed", agent_id: agentId },
      "Nas did not remove the agent's workspace; the next start retries",
    );
  }
}

/** The agents hath holds, with whether each is active, as the reconcile reads them. */
export type AgentStatus = { id: string; active: boolean };

/** readAgentStatuses reads every agent row. */
export function readAgentStatuses(db: Db): () => Promise<AgentStatus[]> {
  return () => db.select({ id: agents.id, active: agents.active }).from(agents);
}

/**
 * reconcileAgentWorkspaces removes the Nas workspace of every agent that hath no longer has or has
 * retired. It does nothing when either read fails, and nothing when hath lists no agent at all (an
 * empty table is a lost database, not a company of zero agents). Each removal is idempotent and
 * logged; one that fails is logged and the rest go on. Returns the agent ids it asked Nas to remove.
 */
export async function reconcileAgentWorkspaces(deps: {
  readAgents: () => Promise<AgentStatus[]>;
  nas: NasClient;
  log: RuntimeLog;
}): Promise<string[]> {
  let known: AgentStatus[];
  let workspaces: Awaited<ReturnType<NasClient["listAgentWorkspaces"]>>;
  try {
    known = await deps.readAgents();
    workspaces = await deps.nas.listAgentWorkspaces();
  } catch (err) {
    deps.log.error({ err, code: "agent_workspace_reconcile_skipped" }, "agent workspaces not reconciled: a read failed");
    return [];
  }
  if (known.length === 0) {
    deps.log.error({ code: "agent_workspace_reconcile_skipped" }, "agent workspaces not reconciled: hath lists no agents");
    return [];
  }
  const active = new Set(known.filter((agent) => agent.active).map((agent) => agent.id));
  const gone = workspaces.map((workspace) => workspace.agent_id).filter((id) => !active.has(id));
  deps.log.info(
    { code: "agent_workspace_reconcile", workspaces: workspaces.length, to_remove: gone.length },
    "reconciling agent workspaces",
  );
  for (const id of gone) {
    await removeAgentWorkspace(deps, id);
  }
  return gone;
}
