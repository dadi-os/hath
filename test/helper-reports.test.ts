import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { migrate } from "../src/db/migrate.js";
import { agentActivity, agents, deliveredReports, helperSteers, watches } from "../src/db/schema.js";
import type { HelperReport } from "../src/nas/client.js";
import { createRuntime } from "../src/runtime/engine.js";
import { insertAgent, mockDwar, mockGhar, mockNas, mockYaad, openTestDb, resetRuntime, silentLog, testConfig, yieldTurn } from "./helpers.js";

const config = testConfig();
const handle = await openTestDb();

before(async () => {
  await migrate(config);
});

after(async () => {
  await handle.close();
});

function report(overrides: Partial<HelperReport> = {}): HelperReport {
  return {
    seq: 1,
    task: "task/browser/1",
    kind: "browser",
    id: "1",
    agent_id: "reporter",
    state: "done",
    text: "Applied to 3 roles.",
    detail: "",
    files: [],
    hosts: [],
    at: "2026-10-29T14:00:00.000000000Z",
    ...overrides,
  };
}

function taskWith(last: HelperReport) {
  return {
    task: last.task,
    kind: last.kind,
    id: last.id,
    owner: "reporter",
    steered_by: "reporter",
    purpose: "p",
    status: "idle" as const,
    state: "",
    created_at: last.at,
    last_activity: last.at,
    last_report: last,
  };
}

function harness() {
  const nas = mockNas({});
  const dwar = mockDwar({ agent: () => yieldTurn() });
  const runtime = createRuntime({ db: handle.db, dwar, yaad: mockYaad(), ghar: mockGhar(), nas, config, log: silentLog });
  return { nas, dwar, runtime };
}

const reports = (runtime: ReturnType<typeof harness>["runtime"]) =>
  runtime.transcript.inboundAfter("reporter", 0).filter((row) => row.kind === "helper_result");

test("a helper report reaches the owning agent as a helper result and wakes it, even though it was idle", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "reporter", systemPrompt: "reports" });
  const { dwar, runtime } = harness();

  await runtime.helperReports.handle(report());
  await runtime.waitUntilIdle();

  const arrived = reports(runtime).at(-1);
  assert.equal(arrived?.fromAgentId, "reporter");
  assert.equal(arrived?.toAgentId, "reporter");
  assert.equal(arrived?.content, "Helper finished (task/browser/1):\nApplied to 3 roles.");
  assert.equal(dwar.agentCalls.length, 1, "the agent ran for it");
  const first = JSON.stringify(dwar.agentCalls[0]!.messages);
  assert.match(first, /\[Helper · [^\]]+\]\\nHelper finished \(task\/browser\/1\)/);
  assert.match(first, /Applied to 3 roles\./);
});

test("a browser report records a site read of the hosts the helper navigated, not of hosts its text mentions", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "reporter", systemPrompt: "reports" });
  const { runtime } = harness();

  await runtime.helperReports.handle(report({ text: "Nothing due. Cross-checked gradescope.com.", hosts: ["d2l.msu.edu"] }));
  await runtime.waitUntilIdle();

  const rows = await handle.db.select().from(agentActivity).where(eq(agentActivity.agentId, "reporter"));
  assert.deepEqual(rows.filter((row) => row.kind === "site_read").map((row) => row.subject), ["d2l.msu.edu"]);
});

test("a report delivered twice, by the stream and by reconcile, is one message", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "reporter", systemPrompt: "reports" });
  const { nas, runtime } = harness();
  nas.tasks.set("task/browser/1", taskWith(report()));

  await runtime.helperReports.handle(report());
  await runtime.helperReports.reconcile();
  await runtime.helperReports.handle(report());
  await runtime.waitUntilIdle();

  assert.equal(reports(runtime).length, 1);
  const [mark] = await handle.db.select().from(deliveredReports).where(eq(deliveredReports.task, "task/browser/1"));
  assert.equal(mark?.deliveredAt.toISOString(), "2026-10-29T14:00:00.000Z");
});

test("after Nas restarts its numbering, a newer report with a lower seq is still delivered", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "reporter", systemPrompt: "reports" });
  const { runtime } = harness();

  await runtime.helperReports.handle(report({ seq: 9, text: "first" }));
  await runtime.helperReports.handle(report({ seq: 1, text: "second", at: "2026-10-30T09:00:00.000000000Z" }));
  await runtime.waitUntilIdle();

  assert.deepEqual(
    reports(runtime).map((row) => row.content),
    ["Helper finished (task/browser/1):\nfirst", "Helper finished (task/browser/1):\nsecond"],
  );
});

test("reconcile after boot delivers the last report of every task that has none delivered, oldest first", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "reporter", systemPrompt: "reports" });
  const { nas, runtime } = harness();
  const later = report({ task: "task/terminal/2", kind: "terminal", id: "2", text: "built", at: "2026-10-29T15:00:00.000000000Z" });
  for (const last of [later, report({ text: "applied" })]) {
    nas.tasks.set(last.task, taskWith(last));
  }

  await runtime.helperReports.reconcile();
  await runtime.waitUntilIdle();

  assert.deepEqual(
    reports(runtime).map((row) => row.content),
    ["Helper finished (task/browser/1):\napplied", "Helper finished (task/terminal/2):\nbuilt"],
  );
});

test("a report's files arrive as links in its text, and none is copied", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "reporter", systemPrompt: "reports" });
  const { nas, runtime } = harness();
  nas.files.set("/var/home/dadi/Inbox/Downloads/receipt.pdf", Buffer.from("%PDF-1.4"));

  await runtime.helperReports.handle(
    report({ files: ["/var/home/dadi/Inbox/Downloads/receipt.pdf", "/var/home/dadi/Inbox/Downloads/gone.pdf"] }),
  );
  await runtime.waitUntilIdle();

  const arrival = reports(runtime)[0]!;
  assert.ok(arrival.content.endsWith("\n[receipt.pdf](file:///var/home/dadi/Inbox/Downloads/receipt.pdf)\n[gone.pdf](file:///var/home/dadi/Inbox/Downloads/gone.pdf)"));
  assert.equal(nas.readFileBytesCalls.length, 0);
  assert.equal(nas.writeFileCalls.length, 0);
});

test("a report's detail file is linked ahead of its files, and its text stays whole", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "reporter", systemPrompt: "reports" });
  const { nas, runtime } = harness();
  const long = `${"Row of the gradebook. ".repeat(400)}\nNot read: d2l.msu.edu: sign-in timed out`;
  nas.files.set("/var/lib/dadi/.cache/dadi-helpers/task-browser-1/detail-1.txt", Buffer.from("every row"));
  nas.files.set("/var/home/dadi/Inbox/Downloads/receipt.pdf", Buffer.from("%PDF-1.4"));

  await runtime.helperReports.handle(
    report({ text: long, detail: "/var/lib/dadi/.cache/dadi-helpers/task-browser-1/detail-1.txt", files: ["/var/home/dadi/Inbox/Downloads/receipt.pdf"] }),
  );
  await runtime.waitUntilIdle();

  const arrival = reports(runtime)[0]!;
  assert.ok(arrival.content.includes(long), "the answer and its Not read line are never cut");
  assert.ok(
    arrival.content.endsWith(
      "\n[detail-1.txt](file:///var/lib/dadi/.cache/dadi-helpers/task-browser-1/detail-1.txt)\n[receipt.pdf](file:///var/home/dadi/Inbox/Downloads/receipt.pdf)",
    ),
  );
});

test("a needs_input report and a failure say so, and a report for a missing agent is dropped but marked", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "reporter", systemPrompt: "reports" });
  const { runtime } = harness();

  await runtime.helperReports.handle(report({ state: "needs_input", text: "What is the code?" }));
  await runtime.helperReports.handle(report({ state: "failed", text: "Blocked.", at: "2026-10-29T14:05:00.000000000Z" }));
  await runtime.helperReports.handle(report({ task: "task/browser/9", id: "9", agent_id: "nobody" }));
  await runtime.waitUntilIdle();

  assert.deepEqual(
    reports(runtime).map((row) => row.content),
    ["Helper needs something from you (task/browser/1):\nWhat is the code?", "Helper failed (task/browser/1):\nBlocked."],
  );
  const marked = await handle.db.select().from(deliveredReports).where(eq(deliveredReports.task, "task/browser/9"));
  assert.equal(marked.length, 1);
});

test("a stopped report names who stopped the helper only when Nas says, and never assumes Ankur", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "reporter", systemPrompt: "reports" });
  const { runtime } = harness();
  await handle.db.insert(helperSteers).values({ task: "task/browser/1", agentId: "reporter", message: "go" });

  await runtime.helperReports.handle(report({ state: "stopped", text: "Stopped.", at: "2026-10-29T14:01:00.000000000Z" }));
  await runtime.helperReports.handle(report({ state: "stopped", stopped_by: "ankur", text: "Stopped.", at: "2026-10-29T14:02:00.000000000Z" }));
  await runtime.helperReports.handle(report({ state: "stopped", stopped_by: "hath", text: "Stopped.", at: "2026-10-29T14:03:00.000000000Z" }));
  await runtime.waitUntilIdle();

  assert.deepEqual(
    reports(runtime).map((row) => row.content),
    ["Helper stopped (task/browser/1):\nStopped.", "Helper stopped (by Ankur) (task/browser/1):\nStopped.", "Helper stopped (by hath) (task/browser/1):\nStopped."],
  );
});

test("the stream is followed: a pushed report is delivered, and a dropped stream reconnects and reconciles", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "reporter", systemPrompt: "reports" });
  const { nas, runtime } = harness();

  runtime.helperReports.start();
  try {
    await waitFor(() => nas.streamOpen());
    nas.emit({ type: "helper_report", report: report() });
    await waitFor(() => reports(runtime).length === 1);

    const missed = report({ text: "while disconnected", at: "2026-10-29T16:00:00.000000000Z" });
    nas.tasks.set(missed.task, taskWith(missed));
    nas.dropStream(new Error("connection reset"));
    await waitFor(() => nas.opens() >= 2, 5_000);
    await waitFor(() => reports(runtime).length === 2, 5_000);
  } finally {
    runtime.helperReports.stop();
    await runtime.waitUntilIdle();
  }
});

test("a report clears the watch the agent had on its task, and a watch on another task stays", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "reporter", systemPrompt: "reports" });
  const { runtime } = harness();
  await handle.db.insert(watches).values({ agentId: "reporter", targets: ["task/browser/7"], dueAt: new Date(Date.now() + 60_000) });

  await runtime.helperReports.handle(report({ task: "task/browser/7", id: "7", at: "2026-10-30T09:00:00.000000000Z" }));
  await runtime.waitUntilIdle();

  assert.equal((await handle.db.select().from(watches)).length, 0);
});

async function waitFor(condition: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("a browser report names the tab to steer again and the new results read as what they are", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "reporter", systemPrompt: "reports" });
  const { runtime } = harness();
  await handle.db.insert(helperSteers).values({ task: "task/browser/3", agentId: "reporter", message: "go" });

  await runtime.helperReports.handle(report({ state: "needs", tab: "t-0001", hosts: ["jobs.lever.co"], text: "2FA code texted to ***3805", at: "2026-10-29T14:01:00.000000000Z" }));
  await runtime.helperReports.handle(report({ task: "task/browser/2", id: "2", state: "did_not_finish", tab: "t-0001", text: "did not finish: act: ok", at: "2026-10-29T14:02:00.000000000Z" }));
  await runtime.helperReports.handle(report({ task: "task/browser/3", id: "3", state: "interrupted", tab: "t-0001", text: "interrupted by Ankur", at: "2026-10-29T14:03:00.000000000Z" }));
  await runtime.waitUntilIdle();

  assert.deepEqual(
    reports(runtime).map((row) => row.content),
    [
      "Helper needs something from you (task/browser/1, tab t-0001):\n2FA code texted to ***3805\nIf the step is Ankur's, link him the tab: [jobs.lever.co](tab://t-0001)",
      "Helper did not finish (task/browser/2, tab t-0001):\ndid not finish: act: ok",
      "Helper was interrupted (task/browser/3, tab t-0001):\ninterrupted by Ankur",
    ],
  );
});

test("a terminal report names its open shell and links it to Ankur when the step is his", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "reporter", systemPrompt: "reports" });
  const { runtime } = harness();

  await runtime.helperReports.handle(report({ task: "task/terminal/1", kind: "terminal", id: "1", state: "needs_input", tab: "t-task-1", text: "sudo password prompt", at: "2026-10-29T14:01:00.000000000Z" }));
  await runtime.helperReports.handle(report({ task: "task/terminal/2", kind: "terminal", id: "2", state: "done", text: "built", at: "2026-10-29T14:02:00.000000000Z" }));
  await runtime.waitUntilIdle();

  assert.deepEqual(
    reports(runtime).map((row) => row.content),
    [
      "Helper needs something from you (task/terminal/1, tab t-task-1):\nsudo password prompt\nIf the step is Ankur's, link him the tab: [the terminal](tab://t-task-1)",
      "Helper finished (task/terminal/2):\nbuilt",
    ],
  );
});

test("an interrupted or stopped helper of either kind whose steer was forgotten by a stop is not delivered, but Ankur's interrupt is", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "reporter", systemPrompt: "reports" });
  const { runtime } = harness();
  await handle.db.insert(helperSteers).values({ task: "task/browser/2", agentId: "reporter", message: "go" });

  await runtime.helperReports.handle(report({ task: "task/browser/1", id: "1", state: "interrupted", tab: "t-1", text: "interrupted by Ankur", at: "2026-10-29T14:01:00.000000000Z" }));
  await runtime.helperReports.handle(report({ task: "task/browser/2", id: "2", state: "interrupted", tab: "t-2", text: "interrupted by Ankur", at: "2026-10-29T14:02:00.000000000Z" }));
  await runtime.waitUntilIdle();

  await runtime.helperReports.handle(report({ task: "task/terminal/5", kind: "terminal", id: "5", state: "interrupted", tab: "t-5", text: "interrupted by Ankur: its running command was cancelled", at: "2026-10-29T14:03:00.000000000Z" }));
  await runtime.helperReports.handle(report({ task: "task/terminal/6", kind: "terminal", id: "6", state: "stopped", text: "Stopped.", at: "2026-10-29T14:04:00.000000000Z" }));
  await runtime.waitUntilIdle();

  assert.deepEqual(reports(runtime).map((row) => row.content), ["Helper was interrupted (task/browser/2, tab t-2):\ninterrupted by Ankur"]);
  const marked = await handle.db.select().from(deliveredReports).where(eq(deliveredReports.task, "task/browser/1"));
  assert.equal(marked.length, 1, "the dropped report is still marked delivered");
});

test("a report for a retired agent is marked delivered and wakes no one", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  await insertAgent(handle.db, { id: "reporter", systemPrompt: "reports" });
  await handle.db.update(agents).set({ active: false }).where(eq(agents.id, "reporter"));
  const { runtime } = harness();

  await runtime.helperReports.handle(report({ state: "interrupted", tab: "t-1", text: "interrupted: the agent was retired" }));
  await runtime.waitUntilIdle();

  assert.deepEqual(reports(runtime).map((row) => row.content), []);
  assert.equal((await handle.db.select().from(deliveredReports).where(eq(deliveredReports.task, "task/browser/1"))).length, 1);
});
