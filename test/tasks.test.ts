import { HathError } from "../src/errors.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { listTerminals, parseTaskAddress, steerBrowser, steerTerminal, stopTask } from "../src/tools/helper/tasks.js";
import type { ToolContext } from "../src/tools/shared.js";
import { mockNas } from "./helpers.js";

function ctxFor(nas: ReturnType<typeof mockNas>, callerId: string | null = "networking-specialist") {
  const emitted: unknown[] = [];
  const noted: unknown[] = [];
  const db = { insert: () => ({ values: (row: unknown) => ({ onConflictDoUpdate: async () => void noted.push(row) }) }) };
  const ctx = { nas, db, callerId, events: { emit: (event: unknown) => emitted.push(event) } } as unknown as ToolContext;
  return { ctx, emitted, noted };
}

test("steer_browser without a tab opens one and returns its handle at once", async () => {
  const nas = mockNas();
  const { ctx, emitted, noted } = ctxFor(nas);
  const result = await steerBrowser.handler(ctx, { message: "sign in to LinkedIn and read my inbox" });
  assert.deepEqual(noted, [{ task: "task/browser/1", agentId: "networking-specialist", message: "sign in to LinkedIn and read my inbox" }], "the steer is remembered, so the agent's pending items include the run");
  assert.equal(result.isError, false);
  assert.deepEqual(JSON.parse(result.content), { tab: "tab-1" });
  assert.deepEqual(nas.steerBrowserCalls, [{ agent_id: "networking-specialist", message: "sign in to LinkedIn and read my inbox" }]);
  assert.equal(emitted.length, 1, "the UI is told the sessions changed");
});

test("steer_browser with a tab continues on that tab, and a gone tab is a tool error that says what to do", async () => {
  const nas = mockNas();
  const { ctx } = ctxFor(nas);
  await steerBrowser.handler(ctx, { message: "start" });
  const again = await steerBrowser.handler(ctx, { tab: "tab-1", message: "the code is 123456" });
  assert.deepEqual(JSON.parse(again.content), { tab: "tab-1" });
  assert.equal(nas.steerBrowserCalls[1]?.tab, "tab-1");
  const gone = await steerBrowser.handler(ctx, { tab: "tab-99", message: "x" });
  assert.equal(gone.isError, true);
  assert.match(gone.content, /^tab_gone: .*Steer again without tab/);
  assert.equal(nas.startTaskCalls.length, 0, "browser steers never use the terminal task routes");
});

test("steer_browser takes a tab:// link as the tab it names and refuses another scheme", async () => {
  const nas = mockNas();
  const { ctx } = ctxFor(nas);
  await steerBrowser.handler(ctx, { message: "start" });
  await steerBrowser.handler(ctx, { tab: "tab://tab-1", message: "next" });
  assert.equal(nas.steerBrowserCalls[1]?.tab, "tab-1");
  await assert.rejects(steerBrowser.handler(ctx, { tab: "folder://f-1", message: "next" }), { type: "invalid_tab" });
});

test("steer_browser with no message lists the agent's open tabs, and a tab without a message is refused", async () => {
  const nas = mockNas();
  const { ctx } = ctxFor(nas, "a1");
  nas.browserTabs.set("a1", [{ tab: "tab-7", domain: "d2l.msu.edu", title: "Home", url: "https://d2l.msu.edu/home", minutes_since_use: 12, working: false }]);
  nas.browserTabs.set("a2", [{ tab: "tab-8", domain: "other.example", title: "Other", url: "https://other.example/", minutes_since_use: 1, working: true }]);
  const listed = await steerBrowser.handler(ctx, {});
  assert.deepEqual(JSON.parse(listed.content), { tabs: [{ tab: "tab-7", domain: "d2l.msu.edu", title: "Home", minutes_since_use: 12, working: false }] });
  assert.equal(nas.steerBrowserCalls.length, 0, "listing starts no run");
  assert.equal((await steerBrowser.handler(ctx, { tab: "tab-7" })).isError, true);
});

test("steer_terminal passes its workdir to Nas as the starting directory", async () => {
  const nas = mockNas();
  const { ctx } = ctxFor(nas);
  await steerTerminal.handler(ctx, { message: "run the tests", workdir: "/var/home/ankur/repo" });
  assert.deepEqual(nas.startTaskCalls[0], {
    kind: "terminal",
    body: { agent_id: "networking-specialist", message: "run the tests", cwd: "/var/home/ankur/repo" },
  });
  assert.equal(steerTerminal.input.safeParse({ message: "x", workdir: "relative" }).success, false);
});

test("the steer tools need an agent identity", async () => {
  const { ctx } = ctxFor(mockNas(), null);
  assert.equal((await steerBrowser.handler(ctx, { message: "x" })).isError, true);
  assert.equal((await steerTerminal.handler(ctx, { message: "x" })).isError, true);
});

test("list_terminals lists the caller's own tasks, and everyone's with all", async () => {
  const nas = mockNas();
  const { ctx } = ctxFor(nas, "a1");
  await nas.startTask("terminal", { agent_id: "a1", message: "portal" });
  await nas.startTask("terminal", { agent_id: "a2", message: "tests" });
  await nas.steerBrowser({ agent_id: "a1", message: "inbox" });
  const task = nas.tasks.get("task/terminal/1")!;
  nas.tasks.set(task.task, { ...task, state: "/var/home/ankur/repo", last_activity: new Date(Date.now() - 12 * 60_000).toISOString(), status: "idle" });

  const own = JSON.parse((await listTerminals.handler(ctx, {})).content).terminals;
  assert.deepEqual(own, [{ id: "task/terminal/1", status: "idle", purpose: "portal", current: "/var/home/ankur/repo", idle_minutes: 12 }]);
  nas.tasks.set(task.task, { ...nas.tasks.get(task.task)!, tab: "t-task-1" });
  const open = JSON.parse((await listTerminals.handler(ctx, {})).content).terminals;
  assert.deepEqual(open[0], { id: "task/terminal/1", status: "idle", tab: "t-task-1", purpose: "portal", current: "/var/home/ankur/repo", idle_minutes: 12 });
  const everyone = JSON.parse((await listTerminals.handler(ctx, { all: true })).content).terminals as Array<{ id: string; owner: string }>;
  assert.deepEqual(everyone.map((entry) => [entry.id, entry.owner]), [["task/terminal/1", "a1"], ["task/terminal/2", "a2"]], "browser runs are not terminals");
});

test("stop_task interrupts a task of either kind and records the stop; a malformed id is refused", async () => {
  const nas = mockNas();
  const { ctx } = ctxFor(nas);
  await steerTerminal.handler(ctx, { message: "build" });
  await steerBrowser.handler(ctx, { message: "read it" });
  for (const id of ["task/terminal/1", "task/browser/2"]) {
    const stopped = await stopTask.handler(ctx, { id });
    assert.deepEqual(JSON.parse(stopped.content), { stopped: id, status: "idle" });
  }
  assert.deepEqual(nas.interruptCalls, ["task/terminal/1", "task/browser/2"]);
  const bad = await stopTask.handler(ctx, { id: "3" });
  assert.equal(bad.isError, true);
  assert.equal(nas.interruptCalls.length, 2);
});

test("a Nas refusal the agent can act on is a tool error with its code and what to do; any other error is thrown", async () => {
  const nas = mockNas();
  const { ctx } = ctxFor(nas);
  const refusing = (type: string, status: number) => ({ ...nas, steerBrowser: async () => { throw new HathError(status, type, "x"); } });
  for (const [type, status, hint] of [["not_your_task", 403, /another agent/], ["not_your_tab", 403, /not one of yours/], ["web_unavailable", 503, /did not start/]] as const) {
    const result = await steerBrowser.handler({ ...ctx, nas: refusing(type, status) } as typeof ctx, { message: "x" });
    assert.equal(result.isError, true);
    assert.match(result.content, new RegExp(`^${type}: `));
    assert.match(result.content, hint);
  }
  const other = { ...nas, steerBrowser: async () => { throw new HathError(409, "busy", "browser is full"); } };
  await assert.rejects(steerBrowser.handler({ ...ctx, nas: other } as typeof ctx, { message: "x" }), { type: "busy" });
  const foreign = { ...nas, steerTask: async () => { throw new HathError(403, "not_your_task", "x"); } };
  assert.match((await steerTerminal.handler({ ...ctx, nas: foreign } as typeof ctx, { id: "task/terminal/1", message: "x" })).content, /^not_your_task: /);
});

test("task addresses parse to a kind and an id, and nothing else does", () => {
  assert.deepEqual(parseTaskAddress("task/browser/3"), { kind: "browser", id: "3" });
  assert.equal(parseTaskAddress("task/other/3"), null);
  assert.equal(parseTaskAddress("browser/3"), null);
});

test("a result over the receipt threshold is saved whole to its file, and a short one or a read_file result is not", async () => {
  const { executeTool } = await import("../src/runtime/tools.js");
  const { ToolDebounce } = await import("../src/runtime/tool-debounce.js");
  const nas = mockNas({});
  const page = "p".repeat(3_000);
  const dwar = {
    webFetch: async () => ({
      pages: [{ url: "https://a.example/", final_url: "https://a.example/", status: 200, title: "A", text: page, error: null, answer: null }],
    }),
  };
  const ctx = {
    db: { select: () => ({ from: () => ({ where: async () => [{ id: "a1", active: true }] }) }) },
    callerId: "a1",
    callerKind: "agent",
    nas,
    dwar,
    files: { nas, dir: "/files" },
    toolDebounce: new ToolDebounce({ base_ms: 1, max_ms: 1 }),
  } as unknown as ToolContext;

  const fetched = await executeTool(ctx, { type: "tool_use", id: "toolu_9", name: "web_fetch", input: { urls: ["https://a.example/"] } });
  assert.equal(fetched.isError, false, fetched.content);
  assert.match(fetched.content, /saved at \/files\/results\/toolu_9\.txt/);
  assert.match(nas.files.get("/files/results/toolu_9.txt")?.toString() ?? "", new RegExp(`=== 1\. https://a\.example/ — A\n${page}`));

  nas.files.set("/h/big.txt", Buffer.from("x".repeat(5_000)));
  await executeTool(ctx, { type: "tool_use", id: "toolu_10", name: "read_file", input: { path: "/h/big.txt" } });
  assert.equal(nas.files.has("/files/results/toolu_10.txt"), false, "a read is cheap to run again");
});
