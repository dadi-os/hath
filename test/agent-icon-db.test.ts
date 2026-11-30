import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { AGENT_ICONS } from "../src/agent-icon.js";
import { migrate } from "../src/db/migrate.js";
import { agents } from "../src/db/schema.js";
import { createRuntime } from "../src/runtime/engine.js";
import type { RuntimeEvent } from "../src/runtime/events.js";
import { executeTool } from "../src/runtime/tools.js";
import type { DwarChatRequest, DwarChatResponse } from "../src/types/domain.js";
import { backfillAgentIcons, countIconless } from "../scripts/backfill-agent-icons.js";
import { insertAgent, mockDwar, mockGhar, mockNas, mockYaad, openTestDb, resetRuntime, silentLog, testConfig } from "./helpers.js";

const config = testConfig();
const handle = await openTestDb();

before(async () => {
  await migrate(config);
});

after(async () => {
  await handle.close();
});

async function appWith() {
  const runtime = createRuntime({ db: handle.db, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas: mockNas(), config, log: silentLog });
  const app = await buildApp(config, { db: handle.db, sql: handle.sql, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas: mockNas(), runtime });
  return { app, runtime };
}

const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const choose = (icon: unknown): DwarChatResponse => ({
  provider: "anthropic",
  content: [{ type: "tool_use", id: "c", name: "choose_icon", input: { icon } }],
  stop_reason: "tool_use",
  usage,
});

test("GET /icons serves the catalogue, and agent records carry icon (null before icons)", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "icon-parent", systemPrompt: "p", icon: "briefcase" });
  await insertAgent(handle.db, { id: "icon-old-child", systemPrompt: "c", parentAgentId: "icon-parent" });
  const { app } = await appWith();

  const icons = await app.inject({ method: "GET", url: "/icons" });
  assert.deepEqual(icons.json(), { version: 1, icons: [...AGENT_ICONS] });

  const list = (await app.inject({ method: "GET", url: "/agents" })).json() as { agents: { id: string; icon: string | null }[] };
  assert.deepEqual(Object.fromEntries(list.agents.map((agent) => [agent.id, agent.icon])), { "icon-parent": "briefcase", "icon-old-child": null });
  const detail = (await app.inject({ method: "GET", url: "/agents/icon-parent" })).json() as { icon: string; children: { icon: string | null }[] };
  assert.equal(detail.icon, "briefcase");
  assert.equal(detail.children[0]?.icon, null);
  await app.close();
});

test("an agent changes its own or a direct child's icon with modify_agent_prompt; a stranger's or a bad key is refused", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "mod-parent", systemPrompt: "p", icon: "briefcase" });
  await insertAgent(handle.db, { id: "mod-child", systemPrompt: "c", parentAgentId: "mod-parent" });
  await insertAgent(handle.db, { id: "mod-stranger", systemPrompt: "s", icon: "star" });
  const { app, runtime } = await appWith();
  const seen: RuntimeEvent[] = [];
  runtime.events.subscribe((event) => {
    seen.push(event);
  });
  const modify = (caller: string, input: Record<string, unknown>) =>
    executeTool(runtime.toolContext(caller), { type: "tool_use", id: "m", name: "modify_agent_prompt", input });
  const iconOf = async (id: string) => (await handle.db.select().from(agents).where(eq(agents.id, id)))[0]?.icon;

  const own = await modify("mod-parent", { agent_id: "mod-parent", icon: "chart" });
  assert.equal(own.isError, false, own.content);
  assert.equal(JSON.parse(own.content).icon, "chart");
  assert.equal(await iconOf("mod-parent"), "chart");
  assert.equal((await modify("mod-parent", { agent_id: "mod-child", icon: "book" })).isError, false);
  assert.equal(await iconOf("mod-child"), "book");
  assert.deepEqual(
    seen.filter((event) => event.type === "agent_modified").map((event) => event.type === "agent_modified" && [event.agent_id, event.icon]),
    [
      ["mod-parent", "chart"],
      ["mod-child", "book"],
    ],
  );

  const bad = await modify("mod-parent", { agent_id: "mod-parent", icon: "laptop" });
  assert.equal(bad.isError, true);
  assert.match(bad.content, /icon must be one of the catalogue keys/);
  assert.equal((await modify("mod-parent", { agent_id: "mod-stranger", icon: "bug" })).isError, true);
  assert.equal(await iconOf("mod-stranger"), "star");
  assert.equal(await iconOf("mod-parent"), "chart");

  const read = await executeTool(runtime.toolContext("mod-child"), { type: "tool_use", id: "g", name: "get_agent", input: { agent_id: "mod-child" } });
  assert.equal(JSON.parse(read.content).icon, "book");
  await app.close();
});

test("the icon backfill: a dry run writes nothing, --apply fills only null icons, failures are skipped and a rerun finishes", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "bf-root", systemPrompt: "Owns school.", icon: "graduation-cap" });
  await insertAgent(handle.db, { id: "bf-chem", systemPrompt: "Owns CHEM 141.", parentAgentId: "bf-root" });
  await insertAgent(handle.db, { id: "bf-music", systemPrompt: "Owns IAH 241.", parentAgentId: "bf-root", icon: "music" });
  await insertAgent(handle.db, { id: "bf-broken", systemPrompt: "Owns nothing.", parentAgentId: "bf-root" });
  const answers: Record<string, unknown> = { "bf-chem": "flask", "bf-broken": "laptop" };
  const calls: { caller: string; request: DwarChatRequest }[] = [];
  const dwar = {
    async complete(request: DwarChatRequest, caller: string) {
      calls.push({ caller, request });
      return choose(answers[caller.replace("hath/", "")]);
    },
  };
  const lines: Record<string, unknown>[] = [];
  const log = (line: Record<string, unknown>) => lines.push(line);
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };

  const dry = await backfillAgentIcons(handle.sql, dwar, { apply: false, intervalMs: 50, limit: null }, log, sleep);
  assert.deepEqual(dry, { agents: 2, chosen: 1, applied: 0, failed: 1, dry_run: true });
  assert.equal(await countIconless(handle.sql), 2);
  assert.deepEqual(calls.map((call) => call.caller), ["hath/bf-chem", "hath/bf-broken"]);
  assert.match(calls[0]?.request.messages[0]?.content as string, /Icons its siblings use: music\n/);
  assert.match(calls[1]?.request.messages[0]?.content as string, /Icons its siblings use: flask, music\n/);
  assert.deepEqual(sleeps, [50]);
  assert.deepEqual(lines.map((line) => line.code), ["icon_chosen", "icon_choice_failed"]);

  const applied = await backfillAgentIcons(handle.sql, dwar, { apply: true, intervalMs: 0, limit: null }, log, sleep);
  assert.deepEqual(applied, { agents: 2, chosen: 1, applied: 1, failed: 1, dry_run: false });
  assert.equal((await handle.db.select().from(agents).where(eq(agents.id, "bf-chem")))[0]?.icon, "flask");
  assert.equal(await countIconless(handle.sql), 1);

  answers["bf-broken"] = "puzzle";
  calls.length = 0;
  const rerun = await backfillAgentIcons(handle.sql, dwar, { apply: true, intervalMs: 0, limit: null }, log, sleep);
  assert.deepEqual(rerun, { agents: 1, chosen: 1, applied: 1, failed: 0, dry_run: false });
  assert.deepEqual(calls.map((call) => call.caller), ["hath/bf-broken"]);
  assert.equal(await countIconless(handle.sql), 0);
  assert.equal((await handle.db.select().from(agents).where(eq(agents.id, "bf-music")))[0]?.icon, "music");
});
