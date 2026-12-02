import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { migrate } from "../src/db/migrate.js";
import { agentActivity, messages, runs } from "../src/db/schema.js";
import { deliverUserMessage } from "../src/runtime/deliver.js";
import { createRuntime } from "../src/runtime/engine.js";
import { executeTool } from "../src/runtime/tools.js";
import { insertAgent, mockDwar, mockGhar, mockNas, mockYaad, openTestDb, resetRuntime, silentLog, testConfig } from "./helpers.js";

const config = testConfig();
const handle = await openTestDb();

before(async () => {
  await migrate(config);
});

after(async () => {
  await handle.close();
});

function harness() {
  return createRuntime({ db: handle.db, dwar: mockDwar({}), yaad: mockYaad(), ghar: mockGhar(), nas: mockNas(), config, log: silentLog });
}

const send = (name: string, input: unknown) => ({ type: "tool_use" as const, id: "send-1", name, input });

/** An agent Ankur has written to, and a tool context for it. */
async function messaged(id: string) {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id, systemPrompt: "agent" });
  const runtime = harness();
  await deliverUserMessage(runtime.deliver, agentId, "what is due Nov 11?");
  await runtime.waitUntilIdle();
  return { agentId, runtime, ctx: runtime.toolContext(agentId) };
}

test("a message to Ankur is delivered as written with no status, and the send is recorded as activity", async () => {
  const { agentId, runtime, ctx } = await messaged("sender-agent");
  const result = await executeTool(ctx, send("send_message", { to: "ankur", content: 'HW3 is due Nov 11. The task "Quiz Nov 14" is separate.' }));
  assert.equal(result.isError, false, result.content);
  assert.deepEqual(Object.keys(JSON.parse(result.content)).sort(), ["content", "seq", "to_agent_id"]);
  const [row] = await handle.db.select().from(messages).where(and(eq(messages.fromAgentId, agentId), eq(messages.kind, "message")));
  assert.equal(row!.content, 'HW3 is due Nov 11. The task "Quiz Nov 14" is separate.');
  assert.equal(row?.toAgentId, null);
  const [activity] = await handle.db.select().from(agentActivity).where(eq(agentActivity.agentId, agentId));
  assert.deepEqual([activity?.kind, activity?.subject], ["send", "ankur"]);
  await runtime.waitUntilIdle();
});

test("send_message takes no status and no requester", async () => {
  const { runtime, ctx, agentId } = await messaged("status-agent");
  const withStatus = await executeTool(ctx, send("send_message", { to: "ankur", content: "Done.", status: "done" }));
  assert.equal(withStatus.isError, true);
  const toRequester = await executeTool(ctx, send("send_message", { to: "requester", content: "x" }));
  assert.equal(toRequester.isError, true);
  assert.match(toRequester.content, /no agent is called "requester".*"ankur"/, "requester is no address: the refusal says whom to address");
  assert.equal((await handle.db.select().from(messages).where(eq(messages.fromAgentId, agentId))).length, 0);
  await runtime.waitUntilIdle();
});

test("an address that cannot be delivered to is an error: itself, a retired agent", async () => {
  const { runtime, agentId, ctx } = await messaged("address-agent");
  assert.match((await executeTool(ctx, send("send_message", { to: agentId, content: "x" }))).content, /yourself/);
  const retiredId = await insertAgent(handle.db, { id: "retired-peer", systemPrompt: "peer" });
  await handle.sql`UPDATE agents SET active = false WHERE id = ${retiredId}`;
  assert.equal((await executeTool(ctx, send("send_message", { to: retiredId, content: "x" }))).isError, true);
  await runtime.waitUntilIdle();
});

test("a message to an agent opens a run of the recipient and is stamped with it", async () => {
  const { runtime, agentId, ctx } = await messaged("ask-agent");
  const peerId = await insertAgent(handle.db, { id: "ask-peer", systemPrompt: "peer" });
  const result = await executeTool(ctx, send("send_message", { to: peerId, content: "Working on it. Due Mon Nov 11, what is open?" }));
  assert.equal(result.isError, false, result.content);
  await runtime.waitUntilIdle();
  const [row] = await handle.db.select().from(messages).where(and(eq(messages.fromAgentId, agentId), eq(messages.toAgentId, peerId)));
  assert.equal(row?.content, "Working on it. Due Mon Nov 11, what is open?", "a message is delivered as written");
  const [peerRun] = await handle.db.select().from(runs).where(eq(runs.agentId, peerId));
  assert.equal(row?.runId, peerRun?.id);
  assert.equal(peerRun?.openedByMessageId, row?.id);
});
