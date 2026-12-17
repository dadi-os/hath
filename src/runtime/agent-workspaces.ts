/**
 * Agent browser workspaces follow their agent. Nas keeps one per agent that has browsed (sign-ins
 * live in it) and never calls hath, so hath tells it when an agent is retired. Nothing else deletes
 * one; at start hath only reports what Nas holds.
 */

import type { Db } from "../db/client.js";
import { agents } from "../db/schema.js";
import type { NasClient } from "../nas/client.js";
import type { RuntimeLog } from "./engine.js";

/** removeAgentWorkspace asks Nas to delete the agent's workspace; a failure is logged. */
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
      "Nas did not remove the agent's workspace",
    );
  }
}

/** The agents hath holds, with whether each is active, as the report reads them. */
export type AgentStatus = { id: string; active: boolean };

/** readAgentStatuses reads every agent row. */
export function readAgentStatuses(db: Db): () => Promise<AgentStatus[]> {
  return () => db.select({ id: agents.id, active: agents.active }).from(agents);
}

/** How many ids of each set the report line names. */
const REPORT_IDS = 5;

/** What the start-up report counted, each set with its first ids. */
export type AgentWorkspaceReport = {
  active: string[];
  retired: string[];
  unmatched: string[];
};

/**
 * reportAgentWorkspaces logs, once and under `agent_workspace_report`, how many of Nas's agent
 * workspaces belong to an active agent, a retired one, or an agent hath has no row for, with the
 * first few ids of each. It deletes nothing: a workspace goes only when its agent is retired
 * (removeAgentWorkspace), and older ones stay on disk, hidden because they are not live. It logs
 * `agent_workspace_report_skipped` and returns null when a read fails.
 */
export async function reportAgentWorkspaces(deps: {
  readAgents: () => Promise<AgentStatus[]>;
  nas: NasClient;
  log: RuntimeLog;
}): Promise<AgentWorkspaceReport | null> {
  let known: AgentStatus[];
  let workspaces: Awaited<ReturnType<NasClient["listAgentWorkspaces"]>>;
  try {
    known = await deps.readAgents();
    workspaces = await deps.nas.listAgentWorkspaces();
  } catch (err) {
    deps.log.error({ err, code: "agent_workspace_report_skipped" }, "agent workspaces not reported: a read failed");
    return null;
  }
  const status = new Map(known.map((agent) => [agent.id, agent.active]));
  const report: AgentWorkspaceReport = { active: [], retired: [], unmatched: [] };
  for (const { agent_id: id } of workspaces) {
    const active = status.get(id);
    (active === undefined ? report.unmatched : active ? report.active : report.retired).push(id);
  }
  deps.log.info(
    {
      code: "agent_workspace_report",
      active: report.active.length,
      retired: report.retired.length,
      unmatched: report.unmatched.length,
      retired_ids: report.retired.slice(0, REPORT_IDS),
      unmatched_ids: report.unmatched.slice(0, REPORT_IDS),
    },
    "agent workspaces on Nas by the state of their agent",
  );
  return report;
}
