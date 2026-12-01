import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { convertScheduledMessages, localParts, routineTitle } from "../src/db/convert-schedules.js";
import { migrate } from "../src/db/migrate.js";
import { legacyReminders, legacyRoutines } from "../src/db/schema.js";
import { insertAgent, openTestDb, resetRuntime, testConfig } from "./helpers.js";

const config = testConfig();
const handle = await openTestDb();

before(async () => {
  await migrate(config);
});

after(async () => {
  await handle.close();
});

test("a converted routine is titled by the first line of its text, cut at 60 characters", () => {
  assert.equal(routineTitle("Morning due check\nRead D2L and record."), "Morning due check");
  assert.equal(routineTitle("\n\nSecond line"), "Second line");
  assert.equal(routineTitle("x".repeat(80)).length, 60);
  assert.equal(routineTitle("   "), "Routine");
});

test("the local time and weekday of an instant come from the box's zone", () => {
  assert.deepEqual(localParts(new Date("2026-11-15T18:00:00Z"), "America/Detroit"), { time: "13:00", weekday: "sun" });
  assert.deepEqual(localParts(new Date("2026-11-16T04:30:00Z"), "America/Detroit"), { time: "23:30", weekday: "sun" });
});

test("scheduled messages convert to routines and reminders, keep their next fire time, and the table is backed up and dropped", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const eduId = await insertAgent(handle.db, { id: "education-specialist", systemPrompt: "edu" });
  const classId = await insertAgent(handle.db, { id: "cse-300-specialist", systemPrompt: "class", parentAgentId: eduId });
  await handle.sql`DROP TABLE IF EXISTS scheduled_messages_backup_20261114`;
  await handle.sql`DROP TABLE IF EXISTS scheduled_messages`;
  await handle.sql`CREATE TABLE scheduled_messages (id uuid PRIMARY KEY, from_agent_id text NOT NULL, to_agent_id text NOT NULL, content text NOT NULL, run_at timestamptz NOT NULL, interval_minutes integer, created_at timestamptz NOT NULL DEFAULT now())`;
  const insert = (id: string, from: string, to: string, content: string, runAt: string, interval: number | null, created: string) =>
    handle.sql`INSERT INTO scheduled_messages (id, from_agent_id, to_agent_id, content, run_at, interval_minutes, created_at) VALUES (${id}, ${from}, ${to}, ${content}, ${runAt}, ${interval}, ${created})`;
  await insert("00000000-0000-4000-8000-000000000001", eduId, eduId, "School email triage\nRead the inbox.", "2026-11-14T12:30:00Z", 1440, "2026-11-01T00:00:00Z");
  await insert("00000000-0000-4000-8000-000000000002", eduId, classId, "Sunday site check\nRead D2L.", "2026-11-15T18:00:00Z", 10080, "2026-11-01T00:00:01Z");
  await insert("00000000-0000-4000-8000-000000000003", eduId, classId, "Sunday site check\nAlso Kritik.", "2026-11-15T18:00:00Z", 10080, "2026-11-01T00:00:02Z");
  await insert("00000000-0000-4000-8000-000000000004", eduId, classId, "Call the advisor", "2026-11-20T15:00:00Z", null, "2026-11-01T00:00:03Z");

  assert.deepEqual(await convertScheduledMessages(handle.db, "America/Detroit"), { routines: 3, reminders: 1 });

  const edu = await handle.db.select().from(legacyRoutines).where(eq(legacyRoutines.agentId, eduId));
  assert.deepEqual(edu.map((row) => [row.title, row.atLocal, row.days, row.setUpBy, row.nextRunAt.toISOString()]), [["School email triage", "07:30", null, null, "2026-11-14T12:30:00.000Z"]]);
  const cls = (await handle.db.select().from(legacyRoutines).where(eq(legacyRoutines.agentId, classId))).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  assert.deepEqual(cls.map((row) => [row.title, row.atLocal, row.days, row.setUpBy]), [
    ["Sunday site check", "13:00", ["sun"], eduId],
    ["Sunday site check (2)", "13:00", ["sun"], eduId],
  ]);
  const [reminder] = await handle.db.select().from(legacyReminders);
  assert.deepEqual([reminder?.agentId, reminder?.authorId, reminder?.jobId, reminder?.note], [classId, eduId, null, "Call the advisor"]);

  assert.equal((await handle.sql`SELECT count(*)::int AS n FROM scheduled_messages_backup_20261114`)[0]?.n, 4);
  assert.equal((await handle.sql`SELECT to_regclass('scheduled_messages') AS found`)[0]?.found, null);
  assert.equal(await convertScheduledMessages(handle.db, "America/Detroit"), null, "nothing left to convert");
  await handle.sql`DROP TABLE scheduled_messages_backup_20261114`;
});

test("a repeating message that is not daily or weekly cannot be a routine: the conversion throws and changes nothing", async () => {
  await resetRuntime(handle.sql, handle.db, config);
  const agentId = await insertAgent(handle.db, { id: "hourly-agent", systemPrompt: "agent" });
  await handle.sql`DROP TABLE IF EXISTS scheduled_messages`;
  await handle.sql`CREATE TABLE scheduled_messages (id uuid PRIMARY KEY, from_agent_id text NOT NULL, to_agent_id text NOT NULL, content text NOT NULL, run_at timestamptz NOT NULL, interval_minutes integer, created_at timestamptz NOT NULL DEFAULT now())`;
  await handle.sql`INSERT INTO scheduled_messages (id, from_agent_id, to_agent_id, content, run_at, interval_minutes) VALUES ('00000000-0000-4000-8000-000000000009', ${agentId}, ${agentId}, 'Every hour', now(), 60)`;
  await assert.rejects(convertScheduledMessages(handle.db, "America/Detroit"), /every 60 minutes/);
  assert.equal((await handle.sql`SELECT count(*)::int AS n FROM scheduled_messages`)[0]?.n, 1);
  assert.equal((await handle.db.select().from(legacyRoutines)).length, 0);
  await handle.sql`DROP TABLE scheduled_messages`;
});
