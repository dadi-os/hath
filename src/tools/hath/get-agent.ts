import { z } from "zod";
import { agentIdSchema } from "../../agent-id.js";
import { HathError } from "../../errors.js";
import { defineTool } from "../types.js";
import { ok, requireAgent } from "../shared.js";

const input = z
  .object({
    agent_id: agentIdSchema,
    section: z.string().trim().min(1).optional(),
  })
  .strict();

type Heading = { level: number; title: string; line: number; path: string[] };

/** The fence a line opens: its character and length, or null (CommonMark: up to 3 spaces, 3+ backticks without a backtick in the info string, or 3+ tildes). */
function fenceOpening(text: string): { char: string; length: number } | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
  if (match === null || (match[1]![0] === "`" && match[2]!.includes("`"))) {
    return null;
  }
  return { char: match[1]![0]!, length: match[1]!.length };
}

/**
 * headings are the ATX headings of `lines` as CommonMark reads them, in order, each with the
 * titles above it: not inside a code fence (closed only by the same character, as long or longer)
 * and not an indented code line (4 spaces or a tab); a closing run of #s counts only after a space.
 * Setext headings (underlined) are not read.
 */
function headings(lines: string[]): Heading[] {
  const found: Heading[] = [];
  const above: Heading[] = [];
  let fence: { char: string; length: number } | null = null;
  lines.forEach((text, line) => {
    if (fence !== null) {
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(text);
      if (closing !== null && closing[1]![0] === fence.char && closing[1]!.length >= fence.length) {
        fence = null;
      }
      return;
    }
    fence = fenceOpening(text);
    const match = fence === null ? /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(text) : null;
    const title = match === null ? "" : (match[2] ?? "").replace(/(^|[ \t]+)#+$/, "").trim();
    if (match === null || title === "") {
      return;
    }
    const level = match[1]!.length;
    while (above.length > 0 && above[above.length - 1]!.level >= level) {
      above.pop();
    }
    const heading = { level, title, line, path: [...above.map((parent) => parent.title), title] };
    above.push(heading);
    found.push(heading);
  });
  return found;
}

/**
 * sectionOf is the part of `charter` under the heading titled `title` (case-insensitive, without
 * its #s): the heading line down to the next heading of the same or a higher level, so a
 * section holds its subsections. `title` may be a path, "Parent > Title", to tell apart headings
 * that share a title. It throws `404 section_not_found` naming the headings (or saying there are
 * none), and `409 section_ambiguous` naming each match by its path and line when several do.
 */
export function sectionOf(charter: string, title: string): string {
  const lines = charter.split("\n");
  const all = headings(lines);
  if (all.length === 0) {
    throw new HathError(404, "section_not_found", "this charter has no headings to read a section by (underlined headings are not read); read it whole without section");
  }
  const wanted = title
    .replace(/^#{1,6}[ \t]+/, "")
    .split(">")
    .map((part) => part.trim().toLowerCase());
  const matches = all.filter((heading) => wanted.every((part, i) => heading.path[heading.path.length - wanted.length + i]?.toLowerCase() === part));
  if (matches.length === 0) {
    throw new HathError(404, "section_not_found", `no heading "${title}" in this charter; its headings are: ${all.map((heading) => heading.title).join(" | ")}`);
  }
  if (matches.length > 1) {
    const named = matches.map((heading) => `"${heading.path.join(" > ")}" (line ${heading.line + 1})`).join(", ");
    const distinct = new Set(matches.map((heading) => heading.path.join(" > "))).size === matches.length;
    throw new HathError(
      409,
      "section_ambiguous",
      distinct ? `${matches.length} headings match "${title}": ${named}; ask for one by its full path` : `${matches.length} headings match "${title}" and share a path, so they cannot be told apart: ${named}; read the charter whole without section`,
    );
  }
  const start = matches[0]!;
  const end = all.find((heading) => heading.line > start.line && heading.level <= start.level)?.line ?? lines.length;
  return lines.slice(start.line, end).join("\n").trimEnd();
}

/**
 * Read any agent: id, charter, icon, parent and retired flag. `section` reads only the part of
 * the charter under one heading. Reading yourself returns no charter, which your system
 * prompt already holds.
 */
export const getAgent = defineTool({
  name: "get_agent",
  description:
    "Read any agent: id, charter (system prompt), icon, parent, whether it is retired. Pass section, a heading's title from the charter (without the #s; \"Parent > Title\" when two share a title), to read only that part: the heading down to the next of its level, subsections included. Reading yourself returns no charter: it is your system prompt.",
  input,
  inputSchema: {
    type: "object",
    properties: {
      agent_id: {
        type: "string",
        description: "Immutable kebab-case id",
      },
      section: {
        type: "string",
        description: "Title of one heading in the charter, or \"Parent > Title\" for a repeated title; reads that part only",
      },
    },
    required: ["agent_id"],
  },
  settledResultChars: 3_000,
  async handler(ctx, parsed) {
    const target = await requireAgent(ctx.db, parsed.agent_id);
    const own = target.id === ctx.callerId;
    return ok({
      name: target.id,
      ...(own
        ? { charter: "yours: already in your system prompt" }
        : parsed.section === undefined
          ? { system_prompt: target.systemPrompt }
          : { section: sectionOf(target.systemPrompt, parsed.section) }),
      icon: target.icon,
      parent_agent_id: target.parentAgentId,
      retired: !target.active,
    });
  },
});
