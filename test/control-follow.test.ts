import assert from "node:assert/strict";
import { test } from "node:test";
import { HathError } from "../src/errors.js";
import type { GharControlRun } from "../src/ghar/client.js";
import { followRun } from "../src/tools/ghar/control-device.js";

const runId = "11111111-1111-4111-8111-111111111111";
const running: GharControlRun = { id: runId, status: "running" };

function follower(reads: Array<GharControlRun | Error>, stopAfter = Infinity) {
  const warnings: unknown[] = [];
  let polls = 0;
  const ctx = {
    ghar: {
      getControl: async () => {
        const next = reads[Math.min(polls, reads.length - 1)]!;
        polls += 1;
        if (next instanceof Error) {
          throw next;
        }
        return next;
      },
    },
    log: { warn: (obj: unknown) => void warnings.push(obj) },
    stopped: () => polls >= stopAfter,
  };
  return { ctx: ctx as unknown as Parameters<typeof followRun>[0], warnings, polls: () => polls };
}

test("a read that fails for a reason that may pass is logged and retried, and the run's answer still arrives", async () => {
  const { ctx, warnings, polls } = follower([new HathError(502, "ghar", "Ghar is unreachable"), new Error("socket hang up"), running, { id: runId, status: "done", result: "Garage closed." }]);
  const result = await followRun(ctx, runId, 1);
  assert.deepEqual(result && { isError: result.isError, content: JSON.parse(result.content) }, { isError: false, content: { result: "Garage closed." } });
  assert.equal(polls(), 4);
  assert.equal(warnings.length, 2);
});

test("408 and 429 are retried like any transient failure", async () => {
  const { ctx, warnings } = follower([new HathError(408, "timeout", "slow"), new HathError(429, "rate_limited", "later"), { id: runId, status: "done", result: "ok" }]);
  const result = await followRun(ctx, runId, 1);
  assert.equal(result?.isError, false);
  assert.equal(warnings.length, 2);
});

test("Ghar's 404 ends the follow as an unknown request, and another refusal as one Ghar will not report on", async () => {
  const unknown = await followRun(follower([new HathError(404, "not_found", "no such run")]).ctx, runId, 1);
  assert.equal(unknown?.isError, true);
  assert.match(unknown!.content, /no longer knows this request/);
  const refused = await followRun(follower([new HathError(401, "ghar", "denied")]).ctx, runId, 1);
  assert.match(refused!.content, /would not report on this request/);
});

test("a stopped agent ends the follow with nothing to say", async () => {
  const { ctx, polls } = follower([running], 3);
  assert.equal(await followRun(ctx, runId, 1), null);
  assert.equal(polls(), 3);
});
