import assert from "node:assert/strict";
import { test } from "node:test";
import { removeAgentWorkspace, reportAgentWorkspaces, type AgentStatus } from "../src/runtime/agent-workspaces.js";
import { HathError } from "../src/errors.js";
import { mockNas } from "./helpers.js";

function recordingLog() {
  const lines: Array<Record<string, unknown>> = [];
  const at = (obj: unknown) => {
    lines.push(obj as Record<string, unknown>);
  };
  return { log: { error: at, info: at, warn: at }, lines };
}

const workspace = (agent: string) => ({ agent_id: agent, workspace_id: `w-${agent}`, live: false });

test("the start-up report counts active, retired and unmatched workspaces and deletes none", async () => {
  const nas = mockNas();
  nas.agentWorkspaces.push(workspace("active-one"), workspace("retired-one"), workspace("deleted-one"));
  const { log, lines } = recordingLog();
  const report = await reportAgentWorkspaces({
    readAgents: async (): Promise<AgentStatus[]> => [
      { id: "active-one", active: true },
      { id: "retired-one", active: false },
    ],
    nas,
    log,
  });
  assert.deepEqual(report, { active: ["active-one"], retired: ["retired-one"], unmatched: ["deleted-one"] });
  assert.equal(nas.removeAgentWorkspaceCalls.length, 0);
  assert.equal(nas.agentWorkspaces.length, 3);
  const line = lines.find((l) => l.code === "agent_workspace_report");
  assert.deepEqual([line?.active, line?.retired, line?.unmatched, line?.retired_ids], [1, 1, 1, ["retired-one"]]);
});

test("the report is skipped, and nothing is deleted, when a read fails", async () => {
  const nas = mockNas();
  nas.agentWorkspaces.push(workspace("some-agent"));
  const { log, lines } = recordingLog();
  const down = async (): Promise<AgentStatus[]> => {
    throw new Error("database down");
  };
  assert.equal(await reportAgentWorkspaces({ readAgents: down, nas, log }), null);
  nas.listAgentWorkspaces = async () => {
    throw new HathError(502, "nas", "Nas is unreachable");
  };
  assert.equal(await reportAgentWorkspaces({ readAgents: async () => [], nas, log }), null);
  assert.equal(nas.removeAgentWorkspaceCalls.length, 0);
  assert.equal(lines.filter((l) => l.code === "agent_workspace_report_skipped").length, 2);
});

test("the retire event removes the workspace, and repeating it or a missing workspace is harmless", async () => {
  const nas = mockNas();
  nas.agentWorkspaces.push(workspace("solo"));
  const { log } = recordingLog();
  await removeAgentWorkspace({ nas, log }, "solo");
  await removeAgentWorkspace({ nas, log }, "solo");
  await removeAgentWorkspace({ nas, log }, "never-browsed");
  assert.equal(nas.agentWorkspaces.length, 0);
  assert.deepEqual(nas.removeAgentWorkspaceCalls, ["solo", "solo", "never-browsed"]);
});

test("a failed removal is logged and does not throw", async () => {
  const nas = mockNas();
  nas.removeAgentWorkspace = async () => {
    throw new HathError(502, "nas", "Nas is unreachable");
  };
  const { log, lines } = recordingLog();
  await removeAgentWorkspace({ nas, log }, "solo");
  assert.ok(lines.some((l) => l.code === "agent_workspace_remove_failed"));
});
