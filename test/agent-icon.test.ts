import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_ICON_CATALOGUE_VERSION, AGENT_ICON_ERROR, AGENT_ICONS, agentIconSchema } from "../src/agent-icon.js";
import { modifyAgentPromptTool } from "../src/runtime/modify.js";
import { spawnAgent } from "../src/tools/hath/spawn-agent.js";
import { chosenIcon, iconRequest, parseArgs } from "../scripts/backfill-agent-icons.js";
import type { DwarChatResponse } from "../src/types/domain.js";

const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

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

test("the backfill's arguments default to a dry run and refuse what it does not know", () => {
  assert.deepEqual(parseArgs([]), { check: false, apply: false, intervalMs: 1500, limit: null });
  assert.deepEqual(parseArgs(["--apply", "--interval-ms", "200", "--limit", "5"]), { check: false, apply: true, intervalMs: 200, limit: 5 });
  assert.deepEqual(parseArgs(["--check"]), { check: true });
  assert.throws(() => parseArgs(["--check", "--apply"]), /--check makes no changes/);
  assert.throws(() => parseArgs(["--limit", "x"]), /needs a whole number/);
  assert.throws(() => parseArgs(["--force"]), /unknown argument --force/);
});

test("the backfill asks with the agent's own words and the icons its siblings use, and forces a catalogue choice", () => {
  const request = iconRequest(
    { id: "cse-335-specialist", description: "Owns: CSE 335.\nAsk for: deadlines.", system_prompt: "x".repeat(5000), parent_agent_id: "education-specialist" },
    ["book", "flask", "book"],
  );
  assert.equal(request.tool_choice, "any");
  assert.equal(request.tools[0]?.name, "choose_icon");
  assert.deepEqual((request.tools[0]?.input_schema as { properties: { icon: { enum: string[] } } }).properties.icon.enum, [...AGENT_ICONS]);
  const content = request.messages[0]?.content as string;
  assert.match(content, /^Agent id: cse-335-specialist\nDirectory description: Owns: CSE 335\.\nAsk for: deadlines\.\nIcons its siblings use: book, flask\nCharter:\n/);
  assert.equal(content.split("Charter:\n")[1]?.length, 2000);
});

test("the backfill takes only a catalogue key from a choose_icon call", () => {
  const turn = (input: Record<string, unknown>, name = "choose_icon"): DwarChatResponse => ({
    provider: "anthropic",
    content: [{ type: "thinking", thinking: "a course" }, { type: "tool_use", id: "t1", name, input }],
    stop_reason: "tool_use",
    usage,
  });
  assert.equal(chosenIcon(turn({ icon: "code" })), "code");
  assert.throws(() => chosenIcon(turn({ icon: "laptop" })), /"laptop", which is not a catalogue key/);
  assert.throws(() => chosenIcon(turn({ icon: "code" }, "yield")), /did not call choose_icon/);
});
