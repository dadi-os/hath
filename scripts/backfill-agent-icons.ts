/**
 * One-off backfill for agent icons (migration 0033 phase A), run by hand on the box, never at boot:
 * each agent made before icons chooses its own from the catalogue, one Dwar `/chat/complete` call
 * per agent, paid as that agent (`X-Dadi-Caller: hath/<id>`), reading its own id, description and
 * charter. Dry run by default; `--apply` writes. Idempotent: only rows whose icon is still null are
 * read or written, so a choice an agent made meanwhile is never overwritten and a rerun finishes what
 * a failure left. `--check` makes no calls and exits 1 while any agent has no icon: it gates the
 * NOT NULL migration (phase B).
 *
 *   npx tsx scripts/backfill-agent-icons.ts [--apply] [--interval-ms 1500] [--limit N]
 *   npx tsx scripts/backfill-agent-icons.ts --check
 *
 * Needs `DATABASE_URL`, `TZ` and the mesh (`dwar.dadi`). Logs one JSON line per agent and a summary.
 */

import { pathToFileURL } from "node:url";
import postgres from "postgres";
import { AGENT_ICON_GUIDANCE, AGENT_ICONS, agentIconSchema, type AgentIcon } from "../src/agent-icon.js";
import { loadConfig } from "../src/config.js";
import { createDwarClient, type DwarClient } from "../src/dwar/client.js";
import type { DwarChatRequest, DwarChatResponse } from "../src/types/domain.js";

/** How much of a charter the choice reads. */
const CHARTER_CHARS = 2_000;

/** The tool the model answers with; its enum is the catalogue. */
const CHOOSE_ICON = "choose_icon";

/** What the backfill is told to do. */
export type BackfillOptions = { apply: boolean; intervalMs: number; limit: number | null };

/** One agent still without an icon, oldest first. */
export type IconlessAgent = { id: string; description: string | null; system_prompt: string; parent_agent_id: string | null };

/** What a run did. */
export type BackfillSummary = { agents: number; chosen: number; applied: number; failed: number; dry_run: boolean };

/** parseArgs reads the command line; an unknown flag or a bad number throws. */
export function parseArgs(argv: string[]): { check: true } | ({ check: false } & BackfillOptions) {
  let apply = false;
  let check = false;
  let intervalMs = 1500;
  let limit: number | null = null;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => {
      const raw = argv[++index];
      const parsed = Number(raw);
      if (raw === undefined || !Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`${arg} needs a whole number, got ${raw ?? "nothing"}`);
      }
      return parsed;
    };
    if (arg === "--apply") {
      apply = true;
    } else if (arg === "--check") {
      check = true;
    } else if (arg === "--interval-ms") {
      intervalMs = value();
    } else if (arg === "--limit") {
      limit = value();
    } else {
      throw new Error(`unknown argument ${arg}; use --apply, --check, --interval-ms N, --limit N`);
    }
  }
  if (check) {
    if (apply) {
      throw new Error("--check makes no changes; leave out --apply");
    }
    return { check: true };
  }
  return { check: false, apply, intervalMs, limit };
}

/** iconRequest is the one-shot call in which `agent` chooses its icon, told which icons its siblings use. */
export function iconRequest(agent: IconlessAgent, siblingIcons: string[]): DwarChatRequest {
  const system = [
    "You choose the icon of one agent in Ankur's personal agent system. Ankur's apps show it beside the agent's name. Read the agent's id, directory description and charter, then call choose_icon once.",
    AGENT_ICON_GUIDANCE,
  ].join("\n\n");
  const lines = [
    `Agent id: ${agent.id}`,
    `Directory description: ${agent.description ?? "(none)"}`,
    `Icons its siblings use: ${siblingIcons.length > 0 ? [...new Set(siblingIcons)].sort().join(", ") : "(none)"}`,
    "Charter:",
    agent.system_prompt.slice(0, CHARTER_CHARS),
  ];
  return {
    system,
    messages: [{ role: "user", content: lines.join("\n") }],
    tools: [
      {
        name: CHOOSE_ICON,
        description: "Set the agent's icon to one catalogue key.",
        input_schema: {
          type: "object",
          properties: { icon: { type: "string", enum: [...AGENT_ICONS] } },
          required: ["icon"],
          additionalProperties: false,
        },
      },
    ],
    tool_choice: "any",
  };
}

/** chosenIcon is the catalogue key the response's choose_icon call names; anything else throws. */
export function chosenIcon(response: DwarChatResponse): AgentIcon {
  const call = response.content.find((block) => block.type === "tool_use" && block.name === CHOOSE_ICON);
  if (call === undefined || call.type !== "tool_use") {
    throw new Error(`the model did not call ${CHOOSE_ICON} (stop_reason ${response.stop_reason})`);
  }
  const icon = (call.input as { icon?: unknown } | null)?.icon;
  const parsed = agentIconSchema.safeParse(icon);
  if (!parsed.success) {
    throw new Error(`the model chose ${JSON.stringify(icon)}, which is not a catalogue key`);
  }
  return parsed.data;
}

/** countIconless is how many agents still have no icon. */
export async function countIconless(sql: postgres.Sql): Promise<number> {
  const [row] = await sql<{ count: number }[]>`SELECT count(*)::int AS "count" FROM "agents" WHERE "icon" IS NULL`;
  return row?.count ?? 0;
}

/**
 * backfillAgentIcons lets each agent without an icon choose one, oldest first, one call at a time
 * with `intervalMs` between calls, and with `apply` writes it where the row still has none. A failed
 * agent is logged and skipped. In a dry run, choices made earlier in the run count as its siblings'.
 */
export async function backfillAgentIcons(
  sql: postgres.Sql,
  dwar: Pick<DwarClient, "complete">,
  options: BackfillOptions,
  log: (line: Record<string, unknown>) => void,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<BackfillSummary> {
  const rows = await sql<IconlessAgent[]>`
    SELECT "id", "description", "system_prompt", "parent_agent_id" FROM "agents"
    WHERE "icon" IS NULL ORDER BY "created_at", "id"
  `;
  const agents = options.limit === null ? rows : rows.slice(0, options.limit);
  const chosen = new Map<string, { parent: string | null; icon: string }>();
  const summary: BackfillSummary = { agents: agents.length, chosen: 0, applied: 0, failed: 0, dry_run: !options.apply };
  for (const [index, agent] of agents.entries()) {
    if (index > 0 && options.intervalMs > 0) {
      await sleep(options.intervalMs);
    }
    try {
      const stored = await sql<{ icon: string }[]>`
        SELECT "icon" FROM "agents"
        WHERE "parent_agent_id" IS NOT DISTINCT FROM ${agent.parent_agent_id} AND "id" <> ${agent.id} AND "icon" IS NOT NULL
      `;
      const siblings = [
        ...stored.map((row) => row.icon),
        ...[...chosen.values()].filter((choice) => choice.parent === agent.parent_agent_id).map((choice) => choice.icon),
      ];
      const icon = chosenIcon(await dwar.complete(iconRequest(agent, siblings), `hath/${agent.id}`));
      summary.chosen++;
      let applied = false;
      if (options.apply) {
        const updated = await sql`UPDATE "agents" SET "icon" = ${icon} WHERE "id" = ${agent.id} AND "icon" IS NULL RETURNING "id"`;
        applied = updated.length === 1;
        summary.applied += applied ? 1 : 0;
      }
      chosen.set(agent.id, { parent: agent.parent_agent_id, icon });
      log({ code: "icon_chosen", agent_id: agent.id, icon, applied });
    } catch (err) {
      summary.failed++;
      log({ code: "icon_choice_failed", agent_id: agent.id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const sql = postgres(config.env.databaseUrl, { onnotice: () => {} });
  const print = (line: Record<string, unknown>) => console.log(JSON.stringify({ time: new Date().toISOString(), ...line }));
  try {
    if (args.check) {
      const remaining = await countIconless(sql);
      print({ code: "icon_check", without_icon: remaining });
      process.exitCode = remaining > 0 ? 1 : 0;
    } else {
      const summary = await backfillAgentIcons(sql, createDwarClient(config), args, print);
      print({ code: "icon_backfill_done", ...summary, without_icon: await countIconless(sql) });
      process.exitCode = summary.failed > 0 ? 1 : 0;
    }
  } finally {
    await sql.end();
  }
}
