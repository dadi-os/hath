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

test("the shared doctrine states the time rules and five hard rules, no preset defaults, and no longer bars cadences", () => {
  const system = readFileSync(new URL("../prompts/system.md", import.meta.url), "utf8");
  for (const phrase of ["America/Detroit", "[Now: …]", "**Looking ahead**", "**The time check.**", "Ankur Desai's time habits", "**Clashes.**"]) {
    assert.ok(system.includes(phrase), phrase);
  }
  assert.doesNotMatch(system, /3 hours|Default to acting|read the syllabus first|14 days|5 PM|08:15|60 minutes|D-1|D\+2|day before, of and after/);
  assert.doesNotMatch(system, /never start from a cadence|only when the words it was set up from/i);
  const hard = system.slice(system.indexOf("## Hard rules"), system.indexOf("## Mail and lifecycle"));
  assert.equal(hard.match(/^\d\. /gm)?.length, 5);
});

test("the shared doctrine sends a human step in a tab to Ankur as a tab link", () => {
  const system = readFileSync(new URL("../prompts/system.md", import.meta.url), "utf8");
  for (const phrase of ["**A human step in a browser tab**", "tab://id", "finishes `needs`"]) {
    assert.ok(system.includes(phrase), phrase);
  }
});

test("the shared doctrine tells file, tab and website links apart, each as a named Markdown link", () => {
  const system = readFileSync(new URL("../prompts/system.md", import.meta.url), "utf8");
  const links = system.slice(system.indexOf("- **Links.**"), system.indexOf("- **A human step in a browser tab**"));
  assert.ok(links.length > 0, "the Links section sits before the human-step rule");
  for (const phrase of ["**A file or folder on the box**", "**A tab you or your helper have open**", "**A place to work, a context, a person to talk to**", "**A website that is none of your tabs**", "never a bare path, a bare URL, or a URL as its own text", "never stands in for the tab", "%20"]) {
    assert.ok(links.includes(phrase), phrase);
  }
  assert.match(links, /\[[^\]]+\]\(box:\/\/\/var\/home\/dadi\/[^\s)]+\)/, "a box link example with an encoded absolute path");
  assert.match(links, /\[[^\]]+\]\(tab:\/\/t-[0-9a-f]+\)/, "a tab link example");
  for (const scheme of ["folder", "workspace", "agent"]) {
    assert.match(links, new RegExp(`\\[[^\\]]+\\]\\(${scheme}://[^\\s)]+\\)`), `a ${scheme} link example`);
  }
  assert.match(links, /\[[^\]]+\]\(https:\/\/[^\s)]+\)/, "a website link example");
});
