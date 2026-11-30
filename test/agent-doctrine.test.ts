import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { agentTools } from "../src/runtime/tool-set.js";

const doctrine = readFileSync(new URL("../prompts/agent.md", import.meta.url), "utf8");
const dwarCopy = new URL("../../dwar/prompts/agent.txt", import.meta.url);

test("every tool the agent doctrine names exists in an agent's tool set", () => {
  const statuses = new Set(["needs_input"]);
  const names = [...new Set([...doctrine.matchAll(/\b([a-z]+(?:_[a-z]+)+)\b/g)].map((match) => match[1]!))].filter((name) => !statuses.has(name));
  assert.ok(names.length >= 3, `the scan found the doctrine's tools: ${names.join(", ")}`);
  const held = new Set(agentTools("anyone").map((tool) => tool.name));
  assert.deepEqual(names.filter((name) => !held.has(name)), []);
});

test("the agent doctrine is Dwar's agent.txt, moved whole", { skip: !existsSync(dwarCopy) && "the dwar checkout is not beside this one (CI)" }, () => {
  assert.equal(doctrine.trim(), readFileSync(dwarCopy, "utf8").trim());
});
