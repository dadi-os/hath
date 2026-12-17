import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { openTestDb } from "./helpers.js";

const handle = await openTestDb();
const statements = readFileSync(new URL("../drizzle/0042_message_kinds.sql", import.meta.url), "utf8").split("--> statement-breakpoint");

after(async () => {
  await handle.close();
});

/** 0042 runs here against `messages` as it stood at 0041, in a schema of its own and one transaction, as the migrator runs it. */
test("0042 splits notice rows into helper_result, tool_result, watch and failure by what they open with, and backs up the old kind", async () => {
  const schema = `kinds_${randomUUID().replaceAll("-", "")}`;
  await handle.sql.unsafe(`CREATE SCHEMA ${schema}`);
  try {
    await handle.sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL search_path TO ${schema}`);
      await tx.unsafe(`CREATE TABLE messages (
        id uuid PRIMARY KEY, content text NOT NULL, kind text NOT NULL,
        CONSTRAINT messages_kind_check CHECK (kind IN ('message', 'notice', 'reminder', 'utterance')))`);
      const rows: Array<[string, string, string]> = [
        ["helper", "Helper finished (task/browser/1):\nDone.", "helper_result"],
        ["browser", "Browser helper was interrupted (task/browser/2, tab t-2):\ninterrupted by Ankur", "helper_result"],
        ["tool", "Result of control_device (cd3), done:\nok", "tool_result"],
        ["lost", "Result of control_device (cd4) lost: hath restarted while it was running.", "tool_result"],
        ["wait", "Your wait timed out after 30 minutes with nothing from what you waited on (check-in 1 of 3).", "watch"],
        ["restart", "Hath restarted while you were working, so you stopped before finishing.", "failure"],
        ["failed", "finance-specialist stopped before finishing because of an error: boom. Work after its last update was not done.", "failure"],
        ["older", "task/browser/1 reported back.", "tool_result"],
      ];
      const ids = new Map(rows.map(([name]) => [name, randomUUID()]));
      for (const [name, content] of rows) {
        await tx`INSERT INTO messages (id, content, kind) VALUES (${ids.get(name)!}, ${content}, 'notice')`;
      }
      const untouched = randomUUID();
      await tx`INSERT INTO messages (id, content, kind) VALUES (${untouched}, 'hi', 'message')`;

      for (const statement of statements) {
        if (statement.replaceAll(/^--.*$/gm, "").trim() !== "") await tx.unsafe(statement);
      }

      const kinds = new Map((await tx`SELECT id, kind FROM messages`).map((row) => [row.id as string, row.kind as string]));
      for (const [name, , expected] of rows) {
        assert.equal(kinds.get(ids.get(name)!), expected, name);
      }
      assert.equal(kinds.get(untouched), "message");
      const backup = await tx`SELECT kind FROM messages_notice_backup_20261217`;
      assert.equal(backup.length, rows.length);
      assert.ok(backup.every((row) => row.kind === "notice"));
      await assert.rejects(tx.savepoint((sp) => sp`INSERT INTO messages (id, content, kind) VALUES (${randomUUID()}, 'x', 'notice')`), "notice is no kind");
    });
  } finally {
    await handle.sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
  }
});
