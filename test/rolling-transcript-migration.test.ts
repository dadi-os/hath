import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { openTestDb } from "./helpers.js";

const handle = await openTestDb();
const statements = readFileSync(new URL("../drizzle/0038_rolling_transcript.sql", import.meta.url), "utf8").split("--> statement-breakpoint");

after(async () => {
  await handle.close();
});

const reminderId = "00000000-0000-4000-8000-0000000000aa";
const wakeOfCadence = "00000000-0000-4000-8000-000000000001";
const wakeOfOneShot = "00000000-0000-4000-8000-000000000002";
const wakeOfAnkur = "00000000-0000-4000-8000-000000000003";

/**
 * 0038 runs here against the tables and columns it touches, as they stood at 0037, in a schema of
 * their own and one transaction as the migrator runs it, and the result is read inside it.
 */
test("0038 turns old firings into titled reminder messages, stamps Ankur's replies with their run, renames wakes to runs and backs up what it drops", async () => {
  const schema = `rolling_${randomUUID().replaceAll("-", "")}`;
  await handle.sql.unsafe(`CREATE SCHEMA ${schema}`);
  try {
    await handle.sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL search_path TO ${schema}`);
      await tx.unsafe(`CREATE TABLE jobs (id uuid PRIMARY KEY, agent_id text, state text)`);
      await tx.unsafe(`CREATE TABLE messages (
        id uuid PRIMARY KEY, seq serial, from_agent_id text, to_agent_id text, content text NOT NULL, kind text NOT NULL,
        status text, job_id uuid, sent_by text, wake_id uuid, created_at timestamptz NOT NULL,
        CONSTRAINT messages_kind_check CHECK (kind IN ('message', 'notice', 'utterance')))`);
      await tx.unsafe(`CREATE INDEX messages_wake_id_idx ON messages (wake_id)`);
      await tx.unsafe(`CREATE TABLE agent_logs (id uuid PRIMARY KEY, job_id uuid, wake_id uuid)`);
      await tx.unsafe(`CREATE TABLE agent_activity (id uuid PRIMARY KEY, job_id uuid)`);
      await tx.unsafe(`CREATE TABLE helper_steers (task text PRIMARY KEY, job_id uuid)`);
      await tx.unsafe(`CREATE TABLE reminders (id uuid PRIMARY KEY, title text, note text NOT NULL, job_id uuid CONSTRAINT reminders_job_id_jobs_id_fk REFERENCES jobs (id) ON DELETE CASCADE, last_job_id uuid)`);
      await tx.unsafe(`CREATE TABLE watches (agent_id text PRIMARY KEY, job_id uuid)`);
      await tx.unsafe(`CREATE TABLE wakes (
        id uuid CONSTRAINT wakes_pkey PRIMARY KEY, agent_id text NOT NULL, started_at timestamptz NOT NULL, ended_at timestamptz,
        reason_kind text NOT NULL, reason_ref text, opened_by_message_id uuid)`);
      await tx.unsafe(`CREATE INDEX wakes_agent_started_idx ON wakes (agent_id, started_at)`);

      const job = randomUUID();
      const parked = randomUUID();
      await tx`INSERT INTO jobs VALUES (${job}, 'a', 'open'), (${parked}, 'a', 'needs_input')`;
      await tx`INSERT INTO reminders VALUES (${reminderId}, 'Email triage', 'Run email triage: read the inbox.', ${job}, ${job})`;
      const at = (minute: number) => new Date(Date.UTC(2026, 10, 30, 12, minute)).toISOString();
      const cadence = randomUUID();
      const oneShot = randomUUID();
      const gone = randomUUID();
      const reply = randomUUID();
      const other = randomUUID();
      const unwoken = randomUUID();
      const asked = randomUUID();
      await tx`INSERT INTO messages (id, from_agent_id, to_agent_id, content, kind, created_at) VALUES
        (${cadence}, 'a', 'a', 'Your reminder "Email triage" fired for its Mon Nov 30 7:00 AM run.', 'notice', ${at(0)}),
        (${oneShot}, 'a', 'a', '[Reminder "Call clinic"] Remind Ankur to call the clinic.', 'notice', ${at(10)}),
        (${gone}, 'a', 'a', 'Your routine "x-post-1430" fired at 2026-11-30T19:30:00.000Z.', 'notice', ${at(20)}),
        (${other}, 'a', 'a', 'task/browser/1 reported back.', 'notice', ${at(21)})`;
      await tx`INSERT INTO messages (id, from_agent_id, to_agent_id, content, kind, status, job_id, sent_by, created_at) VALUES
        (${reply}, 'a', NULL, 'Done: triaged.', 'message', 'done', ${job}, 'agent', ${at(12)}),
        (${asked}, 'a', NULL, 'Which address should I use?', 'message', 'needs_input', ${parked}, 'agent', ${at(40)}),
        (${unwoken}, NULL, 'a', 'fyi', 'message', NULL, NULL, NULL, ${at(50)})`;
      await tx`INSERT INTO wakes VALUES
        (${wakeOfCadence}, 'a', ${at(0)}, ${at(5)}, 'schedule', ${reminderId}, ${cadence}),
        (${wakeOfOneShot}, 'a', ${at(10)}, ${at(15)}, 'schedule', ${randomUUID()}, ${oneShot}),
        (${wakeOfAnkur}, 'a', ${at(30)}, NULL, 'message', NULL, NULL)`;
      await tx`INSERT INTO agent_logs VALUES (${randomUUID()}, ${job}, ${wakeOfCadence})`;

      for (const statement of statements) {
        await tx.unsafe(statement);
      }

      const byId = new Map((await tx`SELECT id, kind, reminder_title, content, run_id FROM messages`).map((row) => [row.id as string, row]));
      assert.deepEqual([byId.get(cadence)!.kind, byId.get(cadence)!.reminder_title, byId.get(cadence)!.content], ["reminder", "Email triage", "Run email triage: read the inbox."]);
      assert.deepEqual([byId.get(oneShot)!.kind, byId.get(oneShot)!.reminder_title, byId.get(oneShot)!.content], ["reminder", "Call clinic", "Remind Ankur to call the clinic."]);
      assert.deepEqual([byId.get(gone)!.kind, byId.get(gone)!.reminder_title], ["reminder", "x-post-1430"], "a firing whose reminder is gone keeps its text and the title it quotes");
      assert.equal(byId.get(other)!.kind, "notice");
      assert.equal(byId.get(reply)!.run_id, wakeOfOneShot, "a message to Ankur joins the run open when it was written");
      assert.equal(byId.get(asked)!.run_id, wakeOfAnkur, "a parked question joins the run still open");
      assert.equal(byId.get(unwoken)!.run_id, null, "a message that opened no run stays without one");

      const backup = await tx`SELECT id, kind, content FROM messages_reminders_backup_20261201 ORDER BY id`;
      assert.equal(backup.length, 3);
      assert.ok(backup.every((row) => row.kind === "notice"));
      const [saved] = await tx`SELECT status, job_id FROM messages_jobs_backup_20261201 WHERE id = ${reply}`;
      assert.deepEqual([saved?.status, saved?.job_id], ["done", job]);
      const [parkedSaved] = await tx`SELECT status, job_id FROM messages_jobs_backup_20261201 WHERE id = ${asked}`;
      assert.deepEqual([parkedSaved?.status, parkedSaved?.job_id], ["needs_input", parked]);
      assert.deepEqual((await tx`SELECT state FROM jobs_backup_20261201 ORDER BY state`).map((row) => row.state), ["needs_input", "open"]);
      const [kept] = await tx`SELECT job_id, last_job_id FROM reminders_jobs_backup_20261201 WHERE id = ${reminderId}`;
      assert.deepEqual([kept?.job_id, kept?.last_job_id], [job, job]);
      assert.equal((await tx`SELECT * FROM reminders`).length, 1, "dropping jobs deletes no reminder through its foreign key");

      const [tables] = await tx`SELECT to_regclass('jobs') AS jobs, to_regclass('wakes') AS wakes, to_regclass('runs') AS runs`;
      assert.deepEqual([tables?.jobs, tables?.wakes, String(tables?.runs)], [null, null, "runs"]);
      const names = (await tx`SELECT conname AS name FROM pg_constraint WHERE conrelid = 'runs'::regclass AND contype <> 'n' UNION SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'runs'`).map((row) => row.name as string);
      assert.deepEqual(names.sort(), ["runs_agent_started_idx", "runs_pkey"]);
      const columns = (await tx`SELECT table_name || '.' || column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND (column_name IN ('job_id', 'last_job_id', 'status', 'sent_by', 'wake_id', 'reason_kind', 'reason_ref')) AND table_name NOT LIKE '%backup%'`).map((row) => row.name as string);
      assert.deepEqual(columns, []);
      const [index] = await tx`SELECT to_regclass('messages_run_id_idx') AS found`;
      assert.equal(String(index?.found), "messages_run_id_idx");
      await assert.rejects(tx.savepoint((sp) => sp`INSERT INTO messages (id, content, kind, reminder_title, created_at) VALUES (${randomUUID()}, 'x', 'notice', 'title', now())`), "only a reminder carries a title");
    });
  } finally {
    await handle.sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
  }
});
