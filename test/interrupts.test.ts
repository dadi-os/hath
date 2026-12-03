import assert from "node:assert/strict";
import { test } from "node:test";
import { Interrupts } from "../src/runtime/interrupts.js";

test("a stop holds passes queued before it and lets a pass queued after it start", () => {
  const interrupts = new Interrupts();
  const queued = interrupts.generation("a");
  assert.equal(interrupts.heldSince("a", queued), false);
  interrupts.hold("a");
  assert.equal(interrupts.heldSince("a", queued), true);
  assert.equal(interrupts.heldSince("a", interrupts.generation("a")), false);
  assert.equal(interrupts.heldSince("b", interrupts.generation("b")), false, "another agent is unaffected");
});
