import assert from "node:assert/strict";
import { test } from "node:test";
import { settledResultChars } from "../src/runtime/tool-set.js";
import { SETTLED_RESULT_MAX_CHARS } from "../src/runtime/window.js";
import { savesResult } from "../src/runtime/files.js";

test("a listing keeps less than a read once settled, and a tool without a size keeps the default", () => {
  for (const listing of ["list_agents", "list_browsers", "list_terminals", "find_files"]) {
    assert.ok(settledResultChars(listing) < settledResultChars("read_file"), listing);
    assert.equal(savesResult(listing), false, `${listing} is rerun, not read back from a file`);
  }
  assert.ok(settledResultChars("recall_memory") < SETTLED_RESULT_MAX_CHARS);
  assert.equal(settledResultChars("web_fetch"), SETTLED_RESULT_MAX_CHARS);
});
