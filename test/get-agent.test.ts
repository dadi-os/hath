import assert from "node:assert/strict";
import { test } from "node:test";
import { sectionOf } from "../src/tools/hath/get-agent.js";
import { HathError } from "../src/errors.js";

const charter = [
  "Intro line.",
  "## Deciding",
  "Decide.",
  "## Application bot",
  "Bots apply.",
  "### Flow",
  "Open, fill, submit.",
  "```",
  "# not a heading",
  "```",
  "### Rules",
  "Never guess.",
  "## Learning loop",
  "Learn.",
].join("\n");

test("a section runs to the next heading of its level and holds its subsections", () => {
  const section = sectionOf(charter, "application bot");
  assert.ok(section.startsWith("## Application bot"));
  assert.ok(section.includes("### Rules\nNever guess."));
  assert.equal(section.includes("Learn."), false);
  assert.equal(section.includes("Decide."), false);
});

test("a subsection stops at the next heading of its own level, and a heading inside a code fence is not one", () => {
  const section = sectionOf(charter, "### Flow");
  assert.ok(section.includes("# not a heading"));
  assert.equal(section.includes("Never guess."), false);
});

test("an unknown title is section_not_found and names the headings", () => {
  assert.throws(
    () => sectionOf(charter, "Nope"),
    (err) => err instanceof HathError && err.type === "section_not_found" && err.message.includes("Deciding | Application bot | Flow | Rules | Learning loop"),
  );
});

test("a title that repeats is section_ambiguous", () => {
  assert.throws(
    () => sectionOf("## A\n### Rules\nx\n## B\n### Rules\ny", "Rules"),
    (err) => err instanceof HathError && err.type === "section_ambiguous",
  );
});
