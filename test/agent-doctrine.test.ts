import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { agentTools } from "../src/runtime/tool-set.js";

const doctrine = readFileSync(new URL("../prompts/agent.md", import.meta.url), "utf8");

test("every tool the agent doctrine names exists in an agent's tool set", () => {
  const names = [...new Set([...doctrine.matchAll(/\b([a-z]+(?:_[a-z]+)+)\b/g)].map((match) => match[1]!))];
  assert.ok(names.length >= 3, `the scan found the doctrine's tools: ${names.join(", ")}`);
  const held = new Set(agentTools().map((tool) => tool.name));
  assert.deepEqual(names.filter((name) => !held.has(name)), []);
});

test("the doctrines speak of one transcript: no jobs, wakes, requesters, statuses or answer times", () => {
  const system = readFileSync(new URL("../prompts/system.md", import.meta.url), "utf8");
  for (const [name, text] of [["agent.md", doctrine], ["system.md", system]] as const) {
    assert.doesNotMatch(text, /\bwakes?\b|requester|needs_input|\bblocked\b|answer time|\[Wake\]|\[Job|job #|"job":/i, name);
  }
});

test("the shared doctrine states the authority model and the delegation contract", () => {
  const system = readFileSync(new URL("../prompts/system.md", import.meta.url), "utf8");
  for (const heading of ["## What is his alone", "## Delegating and owning", "## Asking and reporting", "## Hard rules", "## Mail and lifecycle"]) {
    assert.ok(system.includes(heading), heading);
  }
  assert.doesNotMatch(system, /\bhands, never a decision-maker\b|Never ask anyone to approve/i);
});

test("the send and yield tool texts say a turn of only sends ends the work", () => {
  const send = agentTools().find((tool) => tool.name === "send_message")!;
  const yielding = agentTools().find((tool) => tool.name === "yield")!;
  assert.doesNotMatch(send.description, /does not end the turn/i);
  assert.match(send.description, /ends your work by itself/);
  assert.match(yielding.description, /only sends and steers ends your work/);
});
