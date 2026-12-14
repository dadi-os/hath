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

type Heading = { level: number; title: string; line: number };

/** headings are the markdown headings of `lines`, in order, leaving out lines inside code fences. */
function headings(lines: string[]): Heading[] {
  const found: Heading[] = [];
  let fenced = false;
  lines.forEach((text, line) => {
    if (/^\s*(```|~~~)/.test(text)) {
      fenced = !fenced;
      return;
    }
    const match = fenced ? null : /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(text);
    if (match) {
      found.push({ level: match[1]!.length, title: match[2]!, line });
    }
  });
  return found;
}

/**
 * sectionOf is the part of `charter` under the heading titled `title` (case-insensitive, without
 * its #s): the heading line down to the next heading of the same or a higher level, so a
 * section holds its subsections. It throws `404 section_not_found` naming the headings when none
 * matches, and `409 section_ambiguous` when several do.
 */
export function sectionOf(charter: string, title: string): string {
  const lines = charter.split("\n");
  const all = headings(lines);
  const wanted = title.replace(/^#+\s*/, "").toLowerCase();
  const matches = all.filter((heading) => heading.title.toLowerCase() === wanted);
  if (matches.length === 0) {
    throw new HathError(404, "section_not_found", `no heading "${title}" in this charter; its headings are: ${all.map((heading) => heading.title).join(" | ")}`);
  }
  if (matches.length > 1) {
    throw new HathError(409, "section_ambiguous", `${matches.length} headings are titled "${title}"; ask for the section above them`);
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
    "Read any agent: id, charter (system prompt), icon, parent, whether it is retired. Pass section, a heading's title from the charter (without the #s), to read only that part: the heading down to the next of its level, subsections included. Reading yourself returns no charter: it is your system prompt.",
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
        description: "Title of one heading in the charter; reads that part only",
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
