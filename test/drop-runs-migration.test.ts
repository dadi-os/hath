import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { openTestDb } from "./helpers.js";

const handle = await openTestDb();
const statements = readFileSync(new URL("../drizzle/0039_drop_runs.sql", import.meta.url), "utf8").split("--> statement-breakpoint");

after(async () => {
  await handle.close();
});

/**
 * 0039 runs here against the tables and columns it touches, as they stood at 0038, in a schema of
 * their own and one transaction as the migrator runs it, and the result is read inside it.
 */
test("0039 turns failed runs into pass_failed rows, sets handled_seq short of a run the restart left open, backs up what it drops and drops runs", async () => {
  const schema = `drop_runs_${randomUUID().replaceAll("-", "")}`;
  await handle.sql.unsafe(`CREATE SCHEMA ${schema}`);
  try {
    await handle.sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL search_path TO ${schema}`);
      await tx.unsafe(`CREATE TABLE agents (id text PRIMARY KEY)`);
      await tx.unsafe(`CREATE TABLE messages (id uuid PRIMARY KEY, seq serial, to_agent_id text, run_id uuid, created_at timestamptz NOT NULL)`);
      await tx.unsafe(`CREATE INDEX messages_run_id_idx ON messages (run_id)`);
      await tx.unsafe(`CREATE TABLE agent_logs (
        id uuid PRIMARY KEY, agent_id text, event text NOT NULL, payload jsonb NOT NULL, run_id uuid, created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT agent_logs_event_check CHECK (event IN ('response', 'tool_result')))`);
      await tx.unsafe(`CREATE INDEX agent_logs_run_id_idx ON agent_logs (run_id)`);
      await tx.unsafe(`CREATE TABLE runs (id uuid PRIMARY KEY, agent_id text NOT NULL, opened_by_message_id uuid, started_at timestamptz NOT NULL, ended_at timestamptz, error text)`);

      const at = (minute: number) => new Date(Date.UTC(2026, 11, 3, 12, minute)).toISOString();
      await tx`INSERT INTO agents VALUES ('cut'), ('failed'), ('quiet')`;
      const [done, open, failedRun] = [randomUUID(), randomUUID(), randomUUID()];
      await tx`INSERT INTO runs VALUES
        (${done}, 'cut', NULL, ${at(0)}, ${at(5)}, NULL),
        (${open}, 'cut', NULL, ${at(10)}, NULL, NULL),
        (${failedRun}, 'failed', NULL, ${at(20)}, ${at(25)}, 'run failed: dwar exploded')`;
      const [handled] = await tx`INSERT INTO messages (id, to_agent_id, run_id, created_at) VALUES (${randomUUID()}, 'cut', ${done}, ${at(0)}) RETURNING seq`;
      await tx`INSERT INTO messages (id, to_agent_id, run_id, created_at) VALUES (${randomUUID()}, 'cut', ${open}, ${at(10)})`;
      await tx`INSERT INTO messages (id, to_agent_id, run_id, created_at) VALUES (${randomUUID()}, 'cut', NULL, ${at(11)})`;
      const [failedSeq] = await tx`INSERT INTO messages (id, to_agent_id, run_id, created_at) VALUES (${randomUUID()}, 'failed', ${failedRun}, ${at(20)}) RETURNING seq`;
      const logged = randomUUID();
      await tx`INSERT INTO agent_logs (id, agent_id, event, payload, run_id, created_at) VALUES (${logged}, 'cut', 'response', '{}', ${open}, ${at(12)})`;

      for (const statement of statements) {
        await tx.unsafe(statement);
      }

      const seqs = new Map((await tx`SELECT id, handled_seq FROM agents`).map((row) => [row.id as string, Number(row.handled_seq)]));
      assert.deepEqual(
        [seqs.get("cut"), seqs.get("failed"), seqs.get("quiet")],
        [handled!.seq, failedSeq!.seq, 0],
        "messages of the open run, and any after it began, stay unhandled for boot recovery",
      );
      const failures = await tx`SELECT id, agent_id, payload, created_at FROM agent_logs WHERE event = 'pass_failed'`;
      assert.deepEqual(
        failures.map((row) => [row.id, row.agent_id, row.payload, new Date(row.created_at as string).toISOString()]),
        [[failedRun, "failed", { error: "run failed: dwar exploded" }, at(25)]],
      );
      assert.equal((await tx`SELECT * FROM runs_backup_20261203`).length, 3);
      assert.equal((await tx`SELECT * FROM messages_runs_backup_20261203`).length, 3);
      const [savedLog] = await tx`SELECT run_id FROM agent_logs_runs_backup_20261203 WHERE id = ${logged}`;
      assert.equal(savedLog?.run_id, open);

      const [tables] = await tx`SELECT to_regclass('runs') AS runs, to_regclass('messages_run_id_idx') AS m, to_regclass('agent_logs_run_id_idx') AS l`;
      assert.deepEqual([tables?.runs, tables?.m, tables?.l], [null, null, null]);
      const columns = await tx`SELECT table_name FROM information_schema.columns WHERE table_schema = current_schema() AND column_name = 'run_id' AND table_name NOT LIKE '%backup%'`;
      assert.deepEqual(columns, []);
      await assert.rejects(tx.savepoint((sp) => sp`INSERT INTO agent_logs (id, agent_id, event, payload) VALUES (${randomUUID()}, 'cut', 'other', '{}')`), "the event check still holds");
    });
  } finally {
    await handle.sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
  }
});
