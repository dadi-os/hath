import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { openTestDb } from "./helpers.js";

const handle = await openTestDb();
const statements = readFileSync(new URL("../drizzle/0040_reminder_titles.sql", import.meta.url), "utf8").split("--> statement-breakpoint");

after(async () => {
  await handle.close();
});

/**
 * 0040 runs here against the tables and columns it touches, as they stood at 0039, in a schema of
 * their own and one transaction as the migrator runs it, and the result is read inside it.
 */
test("0040 retitles handle-style reminder titles in reminders, reminder messages and activity, backs up the old ones, and drops the unique index", async () => {
  const schema = `titles_${randomUUID().replaceAll("-", "")}`;
  await handle.sql.unsafe(`CREATE SCHEMA ${schema}`);
  try {
    await handle.sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL search_path TO ${schema}`);
      await tx.unsafe(`CREATE TABLE reminders (id uuid PRIMARY KEY, agent_id text NOT NULL, title text)`);
      await tx.unsafe(`CREATE UNIQUE INDEX reminders_agent_title_idx ON reminders (agent_id, title) WHERE title IS NOT NULL`);
      await tx.unsafe(`CREATE TABLE messages (id uuid PRIMARY KEY, to_agent_id text, kind text NOT NULL, reminder_title text)`);
      await tx.unsafe(`CREATE TABLE agent_activity (id uuid PRIMARY KEY, agent_id text NOT NULL, kind text NOT NULL, subject text NOT NULL)`);

      const agent = "fliks-gg-project-manager";
      const [cadence, proper, otherAgent] = [randomUUID(), randomUUID(), randomUUID()];
      await tx`INSERT INTO reminders VALUES (${cadence}, ${agent}, 'x-replies'), (${proper}, ${agent}, 'Morning send'), (${otherAgent}, 'someone-else', 'x-replies')`;
      const [fired, firedSuffix, firedProper, firedOther, noted] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await tx`INSERT INTO messages VALUES
        (${fired}, ${agent}, 'reminder', 'x-replies'), (${firedSuffix}, ${agent}, 'reminder', 'x-replies-1330'),
        (${firedProper}, ${agent}, 'reminder', 'Morning send'), (${firedOther}, 'someone-else', 'reminder', 'x-replies'),
        (${noted}, ${agent}, 'message', NULL)`;
      const [activity, activityOfSend] = [randomUUID(), randomUUID()];
      await tx`INSERT INTO agent_activity VALUES (${activity}, ${agent}, 'reminder', 'x-replies'), (${activityOfSend}, ${agent}, 'send', 'x-replies')`;

      for (const statement of statements) {
        await tx.unsafe(statement);
      }
      const titles = new Map((await tx`SELECT id, title FROM reminders`).map((row) => [row.id as string, row.title as string]));
      assert.deepEqual([titles.get(cadence), titles.get(proper), titles.get(otherAgent)], ["X replies", "Morning send", "x-replies"]);
      await tx`INSERT INTO reminders VALUES (${randomUUID()}, ${agent}, 'X replies')`;

      const sent = new Map((await tx`SELECT id, reminder_title FROM messages`).map((row) => [row.id as string, row.reminder_title as string | null]));
      assert.deepEqual([sent.get(fired), sent.get(firedSuffix), sent.get(firedProper), sent.get(firedOther), sent.get(noted)], ["X replies", "X replies", "Morning send", "x-replies", null]);
      const subjects = new Map((await tx`SELECT id, subject FROM agent_activity`).map((row) => [row.id as string, row.subject as string]));
      assert.deepEqual([subjects.get(activity), subjects.get(activityOfSend)], ["X replies", "x-replies"]);

      assert.deepEqual((await tx`SELECT id, title FROM reminders_titles_backup_20261203`).map((row) => [row.id, row.title]), [[cadence, "x-replies"]]);
      assert.deepEqual(
        (await tx`SELECT id, reminder_title FROM messages_reminder_titles_backup_20261203 ORDER BY reminder_title`).map((row) => row.reminder_title),
        ["x-replies", "x-replies-1330"],
      );
      assert.equal((await tx`SELECT 1 FROM pg_indexes WHERE schemaname = ${schema} AND indexname = 'reminders_agent_title_idx'`).length, 0);
    });
  } finally {
    await handle.sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
  }
});
