import assert from "node:assert/strict";
import { test } from "node:test";
import type { HelperTask } from "../src/nas/client.js";
import { EventBus, type RuntimeEvent } from "../src/runtime/events.js";
import { PresenceFeed } from "../src/runtime/presence-feed.js";
import { presenceOf, PresenceTracker, TOOL_ACTIVITY, toolActivity, waitingActivity, waitTargets, type PresenceFacts } from "../src/runtime/presence.js";
import { agentTools } from "../src/runtime/tool-set.js";
import type { AgentPresence, JobLedger } from "../src/types/domain.js";
import { silentLog } from "./helpers.js";

const at = new Date("2026-11-29T18:00:00.000Z");

function job(stopped: JobLedger["stopped"] = null): JobLedger {
  return {
    job: 1,
    requester: null,
    opened: { seq: 1, at: at.toISOString(), content: "check piazza" },
    answer_by: null,
    asks: [],
    helpers: [],
    stored: [],
    told: [],
    reminders: [],
    stopped,
  };
}

function task(address: string, extra: Partial<HelperTask> = {}): HelperTask {
  const [, kind, id] = address.split("/") as [string, "browser" | "terminal", string];
  return {
    task: address,
    kind,
    id,
    owner: "a",
    steered_by: "a",
    purpose: "p",
    status: "working",
    state: "",
    created_at: at.toISOString(),
    last_activity: at.toISOString(),
    ...extra,
  };
}

const idle: PresenceFacts = { working: false, run: undefined, job: null, watch: undefined, tasks: [], standing: null };

test("every tool an agent holds has an activity sentence", () => {
  for (const agentId of ["finance-specialist", "browser-worker-site-1"]) {
    const missing = agentTools(agentId)
      .map((tool) => tool.name)
      .filter((name) => TOOL_ACTIVITY[name] === undefined);
    assert.deepEqual(missing, [], agentId);
  }
});

test("activity sentences come from the call's own arguments, one clipped line each", () => {
  const say = (name: string, input: unknown) => toolActivity({ name, input });
  assert.equal(say("web_fetch", { urls: ["https://www.piazza.com/class/x"] }), "Reading piazza.com");
  assert.equal(say("web_fetch", { urls: ["https://piazza.com/a", "https://d2l.msu.edu/b", "https://x.org"] }), "Reading piazza.com and 2 more");
  assert.equal(say("read_file", { path: "/var/home/dadi/School/Semester%201/CSE%20335/syllabus.pdf" }), "Reading syllabus.pdf");
  assert.equal(say("read_file", { path: "/var/home/dadi/Projects/Dadi/README.md" }), "Reading README.md");
  assert.equal(say("edit_file", { path: "/tmp/notes.md", old: "a", new: "b" }), "Editing notes.md");
  assert.equal(say("find_files", { name: "*.pdf" }), "Looking for *.pdf");
  assert.equal(say("find_files", { text: "exam  \n date" }), "Searching files for “exam date”");
  assert.equal(say("recall_memory", { query: "Ankur's GPA" }), "Searching memory");
  assert.equal(say("steer_browser", { message: "go" }), "Starting a browser helper");
  assert.equal(say("steer_terminal", { id: "task/terminal/1", message: "go" }), "Steering a terminal helper");
  assert.equal(say("send_message", { to: "ankur", content: "hi" }), "Messaging Ankur");
  assert.equal(say("send_message", { to: "requester", content: "hi" }), "Replying");
  assert.equal(say("send_message", { to: "finance-specialist", content: "hi" }), "Messaging finance-specialist");
  assert.equal(say("manage_agent", { agent_id: "old-thread", retired: true }), "Retiring old-thread");
  assert.equal(say("manage_agent", { agent_id: "old-thread", retired: false }), "Reactivating old-thread");
  assert.equal(say("web_search", { query: "x".repeat(100) }), `Searching the web for “${"x".repeat(59)}…”`);
  assert.equal(say("remind_me", { title: "Morning brief", note: "p", every: { at: "08:00" } }), "Setting reminder “Morning brief”");
  assert.equal(say("remind_me", { action: "list" }), "Checking reminders");
  assert.equal(say("yield", {}), "Wrapping up");
  assert.equal(say("made_up_tool", {}), null);
  assert.equal(say("read_file", null), "Reading a file");
});

test("presence ranks working over stopped over waiting over idle, as both clients' sheets do", () => {
  const watch = { targets: ["finance-specialist"], since: new Date("2026-11-29T17:55:00.000Z") };
  const stopped = job({ at: "2026-11-29T17:58:00.000Z", by: "ankur" });
  const run = { since: at, activity: "Reading piazza.com" };

  assert.deepEqual(presenceOf({ ...idle, working: true, run, job: stopped, watch }), {
    state: "working",
    activity: "Reading piazza.com",
    waiting_on: [],
    standing: null,
    since: at.toISOString(),
  });
  assert.deepEqual(presenceOf({ ...idle, working: true }), { state: "working", activity: null, waiting_on: [], standing: null, since: null });
  assert.deepEqual(presenceOf({ ...idle, job: stopped, watch }), {
    state: "stopped",
    activity: null,
    waiting_on: [],
    standing: null,
    since: "2026-11-29T17:58:00.000Z",
  });
  assert.deepEqual(presenceOf({ ...idle, job: job(), watch }), {
    state: "waiting",
    activity: "Waiting on finance-specialist",
    waiting_on: [{ kind: "agent", agent_id: "finance-specialist" }],
    standing: null,
    since: "2026-11-29T17:55:00.000Z",
  });
  assert.deepEqual(presenceOf({ ...idle, job: job() }), { state: "idle", activity: null, waiting_on: [], standing: null, since: null });
});

test("standing rides along whatever the state", () => {
  const standing = { status: "needs_input" as const, seq: 30112, content: "Which section?", at: at.toISOString() };
  assert.deepEqual(presenceOf({ ...idle, standing }).standing, standing);
  assert.deepEqual(presenceOf({ ...idle, working: true, standing }).standing, standing);
});

test("a wait on helpers names each by kind and the host of its page in front, as Nas lists it now", () => {
  const targets = waitTargets(
    ["task/browser/3f2a", "task/terminal/9", "task/browser/gone", "finance-specialist"],
    [
      task("task/browser/3f2a", { active_url: "https://www.piazza.com/class/abc" }),
      task("task/terminal/9", { status: "asking", state: "~/Projects/dadi" }),
    ],
  );
  assert.deepEqual(targets, [
    { kind: "helper", task: "task/browser/3f2a", helper: "browser", status: "working", host: "piazza.com" },
    { kind: "helper", task: "task/terminal/9", helper: "terminal", status: "asking", host: null },
    { kind: "helper", task: "task/browser/gone", helper: "browser", status: null, host: null },
    { kind: "agent", agent_id: "finance-specialist" },
  ]);
  assert.equal(
    waitingActivity(targets),
    "Waiting on a browser helper (piazza.com), a terminal helper, a browser helper and finance-specialist",
  );
  assert.equal(waitingActivity(targets.slice(0, 1)), "Waiting on a browser helper (piazza.com)");
  assert.equal(waitingActivity([]), null);
});

test("the tracker keeps a run's start and its step in flight until the run ends", () => {
  const tracker = new PresenceTracker();
  assert.equal(tracker.setActivity("a", "Thinking"), false, "no run, nothing to record");
  tracker.runStarted("a", at);
  assert.deepEqual(tracker.run("a"), { since: at, activity: null });
  assert.equal(tracker.setActivity("a", "Thinking"), true);
  assert.equal(tracker.setActivity("a", "Thinking"), false, "unchanged");
  assert.equal(tracker.setActivity("a", "Reading piazza.com"), true);
  tracker.runEnded("a");
  assert.equal(tracker.run("a"), undefined);
});

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the presence feed coalesces touches, follows the runtime events, and sends only changes", async () => {
  const bus = new EventBus(silentLog);
  const sent: Extract<RuntimeEvent, { type: "agent_presence" }>[] = [];
  bus.subscribe((event) => {
    if (event.type === "agent_presence") {
      sent.push(event);
    }
  });
  const current = new Map<string, AgentPresence>();
  const loads: string[] = [];
  const presence = (state: AgentPresence["state"], activity: string | null = null): AgentPresence => ({ state, activity, waiting_on: [], standing: null, since: null });
  const feed = new PresenceFeed(
    bus,
    async (agentId) => {
      loads.push(agentId);
      return current.get(agentId) ?? presence("idle");
    },
    silentLog,
    20,
  );
  feed.start();

  current.set("a", presence("working", "Thinking"));
  bus.emit({ type: "run_started", agent_id: "a", at: at.toISOString() });
  feed.touch("a");
  feed.touch("a");
  bus.emit({ type: "message", agent_id: "b", from_agent_id: "a", to_agent_id: "b", content: "hi", seq: 1, at: at.toISOString() });
  await tick(60);
  assert.deepEqual(loads.sort(), ["a", "b"]);
  assert.deepEqual(
    sent.map((event) => [event.agent_id, event.presence.state]),
    [
      ["a", "working"],
      ["b", "idle"],
    ],
  );

  feed.touch("a");
  await tick(60);
  assert.equal(sent.length, 2, "an unchanged presence is not sent again");

  current.set("a", presence("waiting", "Waiting on a browser helper"));
  bus.emit({ type: "run_finished", agent_id: "a", at: at.toISOString() });
  await tick(60);
  assert.equal(sent.at(-1)?.presence.activity, "Waiting on a browser helper");

  loads.length = 0;
  bus.emit({ type: "sessions_changed", at: at.toISOString() });
  await tick(60);
  assert.deepEqual(loads, ["a"], "a Nas task change touches the agents last seen waiting");

  bus.emit({ type: "schedules_changed", at: at.toISOString() });
  feed.close();
  bus.emit({ type: "run_started", agent_id: "a", at: at.toISOString() });
  await tick(60);
  assert.deepEqual(loads, ["a"]);
});
