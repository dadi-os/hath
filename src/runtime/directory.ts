/**
 * The agent directory: every active agent's description, listed in every agent's
 * system (see context.ts composeSystem) so an agent knows who to ask for what instead
 * of saying it has no browser or guessing at an owner. Each agent writes its own entry
 * in one template, so every entry reads the same way and any agent can write one.
 */

import { z } from "zod";

/** The longest description an agent may set. */
export const DESCRIPTION_MAX_CHARS = 400;

/** The template every description follows, as the tools that set one show it. */
export const DESCRIPTION_TEMPLATE =
  'Three lines: "Owns: <what you are responsible for>", "Ask for: <what other agents should bring you, with an example or two>", and optionally "Not for: <what looks like yours but goes elsewhere, and to whom>". At most ' +
  `${DESCRIPTION_MAX_CHARS} characters. Example:\nOwns: Ankur's money: budgets, recurring costs, what a decision would cost.\nAsk for: the numbers behind a decision ("what does this lease cost over its term").\nNot for: buying or paying; Ankur says yes to every purchase.`;

/** A description in the template: Owns, Ask for, and an optional Not for, one line each. */
export const descriptionSchema = z
  .string()
  .max(DESCRIPTION_MAX_CHARS, `description is at most ${DESCRIPTION_MAX_CHARS} characters`)
  .transform((text) => text.trim().replace(/\r\n/g, "\n"))
  .refine((text) => /^Owns: [^\n]+\nAsk for: [^\n]+(\nNot for: [^\n]+)?$/.test(text), {
    message: `description must follow the template. ${DESCRIPTION_TEMPLATE}`,
  });

/** How much of a charter stands in for an agent that has no description yet. */
const CHARTER_EXCERPT_CHARS = 160;

/** A directory entry's agent. */
export type DirectoryAgent = {
  id: string;
  description: string | null;
  systemPrompt: string;
};

/**
 * directoryBlock lists every agent given, in the order given (by id): each id, then its
 * description indented under it, or its charter's opening when it has none yet. It
 * depends on nothing about the reader, so every agent's system carries the same bytes and
 * shares one cache entry.
 */
export function directoryBlock(agents: DirectoryAgent[]): string {
  const entries = agents.map((agent) => {
    const body =
      agent.description ??
      `(no description yet) ${clip(agent.systemPrompt.trim().replace(/\s+/g, " "), CHARTER_EXCERPT_CHARS)}`;
    return `- ${agent.id}\n${body
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}`;
  });
  return [
    "Agent directory: every active agent, you included, and what to bring it. Who is a child of whom is not shown (list_agents shows parents). Message the one that owns what you need.",
    ...entries,
  ].join("\n");
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}
