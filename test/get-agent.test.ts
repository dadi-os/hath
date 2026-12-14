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

test("a title that repeats is section_ambiguous naming each path, and a path picks one", () => {
  const doc = "## A\n### Rules\nx\n## B\n### Rules\ny";
  assert.throws(
    () => sectionOf(doc, "Rules"),
    (err) => err instanceof HathError && err.type === "section_ambiguous" && err.message.includes('"A > Rules" (line 2)') && err.message.includes('"B > Rules" (line 5)'),
  );
  assert.equal(sectionOf(doc, "b > rules"), "### Rules\ny");
  assert.throws(
    () => sectionOf("## Rules\nx\n## Rules\ny", "Rules"),
    (err) => err instanceof HathError && err.type === "section_ambiguous" && err.message.includes("cannot be told apart"),
  );
});

test("a fence holding a shorter fence stays open, so the headings after it are still found", () => {
  const doc = "## One\n````md\n```\n## inside\n```\n````\n## Two\nbody\n~~~\n```\n~~~\n## Three";
  assert.equal(sectionOf(doc, "Two"), "## Two\nbody\n~~~\n```\n~~~");
  assert.ok(sectionOf(doc, "Three").startsWith("## Three"));
  assert.throws(() => sectionOf(doc, "inside"), (err) => err instanceof HathError && err.type === "section_not_found");
});

test("a trailing # is part of a title unless a space precedes it, and an indented line is code", () => {
  const doc = "## Notes on C#\na\n## Closed ##\nb\n    ## indented\n## Last";
  assert.ok(sectionOf(doc, "Notes on C#").startsWith("## Notes on C#"));
  assert.ok(sectionOf(doc, "Closed").startsWith("## Closed ##"));
  assert.ok(sectionOf(doc, "Closed").includes("    ## indented"));
});

test("a charter without headings says so instead of listing none", () => {
  assert.throws(
    () => sectionOf("Title\n=====\nbody", "Title"),
    (err) => err instanceof HathError && err.type === "section_not_found" && err.message.includes("no headings"),
  );
});
