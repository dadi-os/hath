import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { openTestDb } from "./helpers.js";

const handle = await openTestDb();
const statements = readFileSync(new URL("../drizzle/0044_file_links.sql", import.meta.url), "utf8").split("--> statement-breakpoint");

after(async () => {
  await handle.close();
});

const old = "[a.pdf](box:///var/home/dadi/Inbox/a.pdf)";
const renamed = "[a.pdf](file:///var/home/dadi/Inbox/a.pdf)";
const prose = "the old box://path scheme and a bare box:///x";

/** migrate runs 0044 twice against throwaway copies of the tables it touches and returns the rows after each run. */
async function migrate(text: string): Promise<{ first: Record<string, string>; second: Record<string, string> }> {
  const schema = `file_links_${randomUUID().replaceAll("-", "")}`;
  await handle.sql.unsafe(`CREATE SCHEMA ${schema}`);
  try {
    return await handle.sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL search_path TO ${schema}`);
      await tx.unsafe(`CREATE TABLE messages (id text PRIMARY KEY, content text NOT NULL, reminder_title text)`);
      await tx.unsafe(`CREATE TABLE reminders (id text PRIMARY KEY, title text, note text NOT NULL)`);
      await tx.unsafe(`CREATE TABLE agents (id text PRIMARY KEY, system_prompt text NOT NULL, description text)`);
      await tx.unsafe(`CREATE TABLE helper_steers (task text PRIMARY KEY, message text NOT NULL)`);
      await tx.unsafe(`CREATE TABLE agent_activity (id text PRIMARY KEY, subject text NOT NULL, digest text NOT NULL)`);
      await tx.unsafe(`CREATE TABLE agent_logs (id text PRIMARY KEY, payload jsonb NOT NULL)`);
      await tx`INSERT INTO messages VALUES ('m', ${text}, ${text})`;
      await tx`INSERT INTO reminders VALUES ('r', ${text}, ${text})`;
      await tx`INSERT INTO agents VALUES ('a', ${text}, ${text})`;
      await tx`INSERT INTO helper_steers VALUES ('t', ${text})`;
      await tx`INSERT INTO agent_activity VALUES ('x', ${text}, ${text})`;
      await tx`INSERT INTO agent_logs VALUES ('l', ${JSON.stringify({ content: [{ type: "text", text }] })}::text::jsonb)`;
      const read = async (): Promise<Record<string, string>> => {
        const rows = await tx<{ k: string; v: string }[]>`
          SELECT 'messages.content' AS k, content AS v FROM messages
          UNION ALL SELECT 'messages.reminder_title', reminder_title FROM messages
          UNION ALL SELECT 'reminders.title', title FROM reminders
          UNION ALL SELECT 'reminders.note', note FROM reminders
          UNION ALL SELECT 'agents.system_prompt', system_prompt FROM agents
          UNION ALL SELECT 'agents.description', description FROM agents
          UNION ALL SELECT 'helper_steers.message', message FROM helper_steers
          UNION ALL SELECT 'agent_activity.subject', subject FROM agent_activity
          UNION ALL SELECT 'agent_activity.digest', digest FROM agent_activity
          UNION ALL SELECT 'agent_logs.text', payload->'content'->0->>'text' FROM agent_logs`;
        return Object.fromEntries(rows.map((row) => [row.k, row.v]));
      };
      for (const statement of statements) {
        await tx.unsafe(statement);
      }
      const first = await read();
      for (const statement of statements) {
        await tx.unsafe(statement);
      }
      return { first, second: await read() };
    });
  } finally {
    await handle.sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
  }
}

test("a box:// Markdown link target becomes file:// in every column that holds agent or user text, and a second run changes nothing", async () => {
  const text = `see ${old} and ${old}`;
  const { first, second } = await migrate(text);
  assert.equal(Object.keys(first).length, 10);
  for (const [column, value] of Object.entries(first)) {
    assert.equal(value, `see ${renamed} and ${renamed}`, column);
  }
  assert.deepEqual(second, first);
});

test("prose that mentions box:// outside a link target is left as written", async () => {
  const { first } = await migrate(`${prose} ${old}`);
  for (const value of Object.values(first)) {
    assert.equal(value, `${prose} ${renamed}`);
  }
});
