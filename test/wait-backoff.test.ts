import assert from "node:assert/strict";
import { test } from "node:test";
import { nextWaitMinutes, timeoutMessage } from "../src/runtime/wait-backoff.js";

const schedule = [30, 120, 360];

test("each empty check-in backs the next wait off, and the spent schedule arms none", () => {
  assert.deepEqual([0, 1, 2, 3, 4].map((checks) => nextWaitMinutes(schedule, checks)), [30, 120, 360, null, null]);
});

test("the timeout message names the check-in and what follows it", () => {
  const first = timeoutMessage({ waited: 30, facts: ["helper is working"], check: 1, limit: 3, next: 120 });
  assert.match(first, /check-in 1 of 3/);
  assert.match(first, /next wait is 120 minutes/);
  assert.match(first, /- helper is working/);
  const last = timeoutMessage({ waited: 360, facts: [], check: 3, limit: 3, next: null });
  assert.match(last, /check-in 3 of 3/);
  assert.match(last, /last check-in: no further wait is armed/);
});
