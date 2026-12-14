import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_ICON_CATALOGUE_VERSION, AGENT_ICON_ERROR, AGENT_ICONS, agentIconSchema } from "../src/agent-icon.js";
import { modifyAgentPromptTool } from "../src/runtime/modify.js";
import { spawnAgent } from "../src/tools/hath/spawn-agent.js";

const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 };

test("the icon catalogue is 60 to 80 unique kebab-case keys at version 1", () => {
  assert.equal(AGENT_ICON_CATALOGUE_VERSION, 1);
  assert.ok(AGENT_ICONS.length >= 60 && AGENT_ICONS.length <= 80, `${AGENT_ICONS.length} keys`);
  assert.equal(new Set(AGENT_ICONS).size, AGENT_ICONS.length);
  for (const key of AGENT_ICONS) {
    assert.match(key, /^[a-z]+(-[a-z]+)*$/, key);
  }
  for (const key of ["briefcase", "dollar", "graduation-cap", "gamepad", "flask"]) {
    assert.ok((AGENT_ICONS as readonly string[]).includes(key), key);
  }
});

test("an icon outside the catalogue, or none, fails naming every valid key", () => {
  assert.equal(agentIconSchema.parse("flask"), "flask");
  for (const bad of [undefined, "", "graduationcap.fill", "Flask"]) {
    const parsed = agentIconSchema.safeParse(bad);
    assert.equal(parsed.success, false);
    assert.equal(parsed.error?.issues[0]?.message, AGENT_ICON_ERROR);
  }
  assert.ok(AGENT_ICON_ERROR.endsWith(AGENT_ICONS.join(", ")));
});

test("spawn_agent requires an icon and shows the catalogue as its enum", () => {
  const schema = spawnAgent.inputSchema as { required: string[]; properties: Record<string, { enum?: string[] }> };
  assert.deepEqual(schema.required, ["id", "system_prompt", "icon"]);
  assert.deepEqual(schema.properties.icon?.enum, [...AGENT_ICONS]);
  assert.equal(spawnAgent.input.safeParse({ id: "a-b", system_prompt: "x" }).success, false);
  assert.equal(spawnAgent.input.safeParse({ id: "a-b", system_prompt: "x", icon: "map" }).success, true);
});

test("modify_agent_prompt takes an optional icon from the catalogue", () => {
  const schema = modifyAgentPromptTool.input_schema as { required: string[]; properties: Record<string, { enum?: string[] }> };
  assert.deepEqual(schema.required, ["agent_id"]);
  assert.deepEqual(schema.properties.icon?.enum, [...AGENT_ICONS]);
});
