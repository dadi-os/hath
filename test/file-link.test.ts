import assert from "node:assert/strict";
import { test } from "node:test";
import { agentLink, fileLink, inboxFolder, linkedPath, tabId, tabLink } from "../src/runtime/file-link.js";

test("fileLink encodes each segment as the clients do, and escapes brackets in the name", () => {
  assert.equal(fileLink("/var/home/ankur/School/hw3.pdf"), "[hw3.pdf](file:///var/home/ankur/School/hw3.pdf)");
  assert.equal(
    fileLink("/var/home/ankur/Inbox/2026-11/Résumé (final) [v2] 100%.pdf"),
    "[Résumé (final) \\[v2\\] 100%.pdf](file:///var/home/ankur/Inbox/2026-11/R%C3%A9sum%C3%A9%20%28final%29%20%5Bv2%5D%20100%25.pdf)",
  );
  assert.equal(fileLink("/a/it's!~*.txt"), "[it's!~*.txt](file:///a/it's!~*.txt)");
});

test("the Inbox folder is the month of the date, zero-padded", () => {
  assert.equal(inboxFolder(new Date(2026, 10, 26, 9, 30)), "/var/home/ankur/Inbox/2026-11");
  assert.equal(inboxFolder(new Date(2027, 0, 2)), "/var/home/ankur/Inbox/2027-01");
});

test("tabLink is the tab:// link the clients parse, with brackets escaped in the title", () => {
  assert.equal(tabLink("t-f2d13353", "jobs.lever.co"), "[jobs.lever.co](tab://t-f2d13353)");
  assert.equal(tabLink("t-0001", "Apply [Lever]"), "[Apply \\[Lever\\]](tab://t-0001)");
});

test("agent links are the same grammar as tab links", () => {
  assert.equal(agentLink("cse-335-specialist", "CSE 335"), "[CSE 335](agent://cse-335-specialist)");
  assert.equal(agentLink("a(1)", "x"), "[x](agent://a%281%29)");
});

test("a link id with nothing, a slash or whitespace is refused with invalid_link_id", () => {
  for (const build of [tabLink, agentLink]) {
    for (const id of ["", "a/b", "a b\n", "t-1/"]) {
      assert.throws(() => build(id, "x"), { type: "invalid_link_id" });
    }
  }
});

test("tabId takes a bare id or a tab:// link target, and refuses anything else", () => {
  assert.equal(tabId("t-f68e203d"), "t-f68e203d");
  assert.equal(tabId("tab://t-f68e203d"), "t-f68e203d");
  for (const bad of ["", "tab://", "tab://a/b", "folder://f-1", "https://x.test/", "a b", "tab://%zz"]) {
    assert.throws(() => tabId(bad), { type: "invalid_tab" }, bad);
  }
});

test("linkedPath decodes a file:// link to the path it names and leaves a plain path alone", () => {
  assert.equal(linkedPath("file:///var/home/ankur/Inbox/R%C3%A9sum%C3%A9%20%28v2%29.pdf"), "/var/home/ankur/Inbox/Résumé (v2).pdf");
  assert.equal(linkedPath("/var/home/ankur/a.txt"), "/var/home/ankur/a.txt");
  assert.throws(() => linkedPath("file:///a/%E0%A4%A"), { type: "invalid_file_link" });
});
