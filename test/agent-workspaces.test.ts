import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileAgentWorkspaces, removeAgentWorkspace, type AgentStatus } from "../src/runtime/agent-workspaces.js";
import { HathError } from "../src/errors.js";
import { mockNas } from "./helpers.js";

function recordingLog() {
  const lines: Array<{ level: string; code: unknown }> = [];
  const at = (level: string) => (obj: unknown) => {
    lines.push({ level, code: (obj as { code?: unknown }).code });
  };
  return { log: { error: at("error"), info: at("info"), warn: at("warn") }, lines };
}

const workspace = (agent: string) => ({ agent_id: agent, workspace_id: `w-${agent}`, live: false });

test("the reconcile removes the workspaces of retired and missing agents and keeps the active ones", async () => {
  const nas = mockNas();
  nas.agentWorkspaces.push(workspace("active-one"), workspace("retired-one"), workspace("deleted-one"));
  const { log, lines } = recordingLog();
  const readAgents = async (): Promise<AgentStatus[]> => [
    { id: "active-one", active: true },
    { id: "retired-one", active: false },
  ];
  const removed = await reconcileAgentWorkspaces({ readAgents, nas, log });
  assert.deepEqual(removed.sort(), ["deleted-one", "retired-one"]);
  assert.deepEqual(nas.agentWorkspaces.map((w) => w.agent_id), ["active-one"]);
  assert.ok(lines.some((l) => l.code === "agent_workspace_removed"));
  assert.deepEqual(await reconcileAgentWorkspaces({ readAgents, nas, log }), [], "a second run has nothing left to do");
});

test("the reconcile removes nothing when a read fails or hath lists no agent", async () => {
  const nas = mockNas();
  nas.agentWorkspaces.push(workspace("some-agent"));
  const { log, lines } = recordingLog();
  const failing = async (): Promise<AgentStatus[]> => {
    throw new Error("database down");
  };
  assert.deepEqual(await reconcileAgentWorkspaces({ readAgents: failing, nas, log }), []);
  assert.deepEqual(await reconcileAgentWorkspaces({ readAgents: async () => [], nas, log }), []);
  nas.listAgentWorkspaces = async () => {
    throw new HathError(502, "nas", "Nas is unreachable");
  };
  assert.deepEqual(await reconcileAgentWorkspaces({ readAgents: async () => [{ id: "x", active: false }], nas, log }), []);
  assert.equal(nas.removeAgentWorkspaceCalls.length, 0);
  assert.equal(lines.filter((l) => l.code === "agent_workspace_reconcile_skipped").length, 3);
});

test("a failed removal is logged and does not stop the others", async () => {
  const nas = mockNas();
  nas.agentWorkspaces.push(workspace("first"), workspace("second"));
  const original = nas.removeAgentWorkspace;
  nas.removeAgentWorkspace = async (id) => {
    if (id === "first") {
      throw new HathError(502, "nas", "Nas is unreachable");
    }
    return original(id);
  };
  const { log, lines } = recordingLog();
  await reconcileAgentWorkspaces({ readAgents: async () => [{ id: "other", active: true }], nas, log });
  assert.deepEqual(nas.agentWorkspaces.map((w) => w.agent_id), ["first"]);
  assert.ok(lines.some((l) => l.code === "agent_workspace_remove_failed"));
});

test("removing an agent's workspace twice is harmless", async () => {
  const nas = mockNas();
  nas.agentWorkspaces.push(workspace("solo"));
  const { log } = recordingLog();
  await removeAgentWorkspace({ nas, log }, "solo");
  await removeAgentWorkspace({ nas, log }, "solo");
  assert.deepEqual(nas.removeAgentWorkspaceCalls, ["solo", "solo"]);
});
