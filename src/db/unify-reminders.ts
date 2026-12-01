/**
 * The one-off that copies the legacy `routines` and `reminders` rows into the unified reminders
 * table (migration 0035), keeping each row's id so the apps' wake reasons and cancels still name
 * it. A routine becomes a recurring reminder that opens a fresh job each run (title, note = its
 * procedure, every day or on its weekdays at its time, next and last run, last job, active,
 * created, runs = the jobs it opened); a reminder becomes a one-shot that continues its job (note,
 * run at, created from the activity row that set it). Rows already present by id are skipped, so
 * a rerun finishes what a crash left. A legacy reminder with an author cannot be expressed and
 * stops the apply. The legacy tables are only read.
 *
 * Run it in the Hath container: `node dist/db/unify-reminders.js` prints the plan row by row (a
 * dry run); `--json` prints every field of every row; `--apply` writes the new rows in one
 * transaction and then verifies them against the legacy rows; `--verify` verifies only.
 */

import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { inArray, sql } from "drizzle-orm";
import { loadConfig } from "../config.js";
import type { Recurrence, Weekday } from "../types/domain.js";
import { createDb, type Db } from "./client.js";
import { legacyReminders, legacyRoutines, reminders, type ReminderRow } from "./schema.js";

/** One planned row: where it came from, the new row, and whether it can be written. */
export type PlannedReminder = {
  source: "routine" | "reminder";
  /** `new` is written by apply; `present` is already in the table by id; `conflict` cannot be written. */
  status: "new" | "present" | "conflict";
  problem: string | null;
  row: ReminderRow;
};

/** The recurrence a legacy routine runs on. */
export function routineRecurrence(atLocal: string, days: readonly string[] | null): Recurrence {
  return { times: [atLocal], days: days === null ? null : ([...days] as Weekday[]), month_days: null, every_minutes: null, between: null, until: null, max_runs: null };
}

/** planUnification reads the legacy tables and the new one and returns what apply would write. */
export async function planUnification(db: Db): Promise<PlannedReminder[]> {
  const routines = await db.select().from(legacyRoutines).orderBy(legacyRoutines.agentId, legacyRoutines.title);
  const oneShots = await db.select().from(legacyReminders).orderBy(legacyReminders.runAt);
  const ids = [...routines.map((row) => row.id), ...oneShots.map((row) => row.id)];
  const present = ids.length === 0 ? [] : await db.select().from(reminders).where(inArray(reminders.id, ids));
  const presentIds = new Set(present.map((row) => row.id));
  const titled = await db.select({ id: reminders.id, agentId: reminders.agentId, title: reminders.title }).from(reminders);
  const runs = await db.execute<{ routine_id: string; n: number }>(sql`select routine_id, count(*)::int as n from jobs where routine_id is not null group by routine_id`);
  const runsOf = new Map(runs.map((row) => [row.routine_id, row.n]));
  const plan: PlannedReminder[] = [];
  for (const routine of routines) {
    const clash = titled.find((row) => row.agentId === routine.agentId && row.title === routine.title && row.id !== routine.id);
    plan.push({
      source: "routine",
      status: presentIds.has(routine.id) ? "present" : clash !== undefined ? "conflict" : "new",
      problem:
        clash !== undefined
          ? `${routine.agentId} already has a reminder titled "${routine.title}" (${clash.id})`
          : routine.setUpBy !== null
            ? `set_up_by ${routine.setUpBy} is not carried over`
            : null,
      row: {
        id: routine.id,
        agentId: routine.agentId,
        title: routine.title,
        note: routine.procedure,
        recurrence: routineRecurrence(routine.atLocal, routine.days),
        runs: runsOf.get(routine.id) ?? 0,
        jobId: null,
        nextRunAt: routine.nextRunAt,
        lastRunAt: routine.lastRunAt,
        lastJobId: routine.lastJobId,
        active: routine.active,
        createdAt: routine.createdAt,
      },
    });
  }
  for (const reminder of oneShots) {
    const [set] = await db.execute<{ at: string | null }>(sql`
      select min(at)::text as at from agent_activity
      where agent_id = ${reminder.agentId} and kind = 'reminder' and subject = ${reminder.runAt.toISOString()} and digest = ${`set: ${reminder.note}`}
    `);
    const createdAt = set?.at == null ? null : new Date(set.at);
    plan.push({
      source: "reminder",
      status: presentIds.has(reminder.id) ? "present" : reminder.authorId !== null || reminder.jobId === null ? "conflict" : "new",
      problem:
        reminder.authorId !== null
          ? `author_id ${reminder.authorId} cannot be expressed (nothing creates it any more); keep it from the backup`
          : reminder.jobId === null
            ? "no job and no author"
            : createdAt === null
              ? "created_at unknown (no activity row set it): the apply time is used"
              : null,
      row: {
        id: reminder.id,
        agentId: reminder.agentId,
        title: null,
        note: reminder.note,
        recurrence: null,
        runs: 0,
        jobId: reminder.jobId,
        nextRunAt: reminder.runAt,
        lastRunAt: null,
        lastJobId: null,
        active: true,
        createdAt: createdAt ?? new Date(),
      },
    });
  }
  return plan;
}

/** applyUnification writes every `new` row of a fresh plan in one transaction; it refuses when any row is a conflict. */
export async function applyUnification(db: Db): Promise<{ written: number; present: number }> {
  return db.transaction(async (tx) => {
    const plan = await planUnification(tx as unknown as Db);
    const conflicts = plan.filter((entry) => entry.status === "conflict");
    if (conflicts.length > 0) {
      throw new Error(`cannot unify: ${conflicts.map((entry) => `${entry.source} ${entry.row.id}: ${entry.problem}`).join("; ")}`);
    }
    const fresh = plan.filter((entry) => entry.status === "new").map((entry) => entry.row);
    if (fresh.length > 0) {
      await tx.insert(reminders).values(fresh);
    }
    return { written: fresh.length, present: plan.length - fresh.length };
  });
}

/**
 * verifyUnification compares every legacy row with its new row by id: agent, title, note, time of
 * day and weekdays, next run (the same instant), last run, last job, active, created. A new row
 * that has fired since (its next run moved on, or a one-shot gone) is reported as `moved on`, not
 * as a mismatch. Returns the problems, [] when all hold.
 */
export async function verifyUnification(db: Db): Promise<{ checked: number; movedOn: string[]; problems: string[] }> {
  const routines = await db.select().from(legacyRoutines);
  const oneShots = await db.select().from(legacyReminders);
  const rows = await db.select().from(reminders);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const problems: string[] = [];
  const movedOn: string[] = [];
  const same = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);
  for (const routine of routines) {
    const row = byId.get(routine.id);
    if (row === undefined) {
      problems.push(`routine ${routine.id} (${routine.agentId} "${routine.title}") is missing`);
      continue;
    }
    const recurrence = routineRecurrence(routine.atLocal, routine.days);
    const fields: [string, boolean][] = [
      ["agent", row.agentId === routine.agentId],
      ["title", row.title === routine.title],
      ["note", row.note === routine.procedure],
      ["recurrence", sameRecurrence(row.recurrence, recurrence)],
      ["created_at", same(row.createdAt, routine.createdAt)],
      ["job", row.jobId === null],
    ];
    for (const [field, holds] of fields) {
      if (!holds) {
        problems.push(`routine ${routine.id} (${routine.agentId} "${routine.title}"): ${field} differs`);
      }
    }
    if (same(row.nextRunAt, routine.nextRunAt)) {
      if (!same(row.lastRunAt, routine.lastRunAt) || row.lastJobId !== routine.lastJobId || row.active !== routine.active) {
        problems.push(`routine ${routine.id} (${routine.agentId} "${routine.title}"): last run, last job or active differs`);
      }
    } else if (row.lastRunAt !== null && row.lastRunAt.getTime() >= routine.nextRunAt.getTime()) {
      movedOn.push(`routine ${routine.id} (${routine.agentId} "${routine.title}") fired at ${row.lastRunAt.toISOString()}`);
    } else {
      problems.push(`routine ${routine.id} (${routine.agentId} "${routine.title}"): next run ${row.nextRunAt.toISOString()} is not ${routine.nextRunAt.toISOString()}`);
    }
  }
  for (const reminder of oneShots) {
    const row = byId.get(reminder.id);
    if (row === undefined) {
      if (reminder.runAt.getTime() <= Date.now()) {
        movedOn.push(`reminder ${reminder.id} (${reminder.agentId}) fired at ${reminder.runAt.toISOString()} and is gone`);
      } else {
        problems.push(`reminder ${reminder.id} (${reminder.agentId}) is missing`);
      }
      continue;
    }
    const fields: [string, boolean][] = [
      ["agent", row.agentId === reminder.agentId],
      ["note", row.note === reminder.note],
      ["next run", same(row.nextRunAt, reminder.runAt)],
      ["job", row.jobId === reminder.jobId],
      ["one-shot", row.recurrence === null && row.title === null && row.active],
    ];
    for (const [field, holds] of fields) {
      if (!holds) {
        problems.push(`reminder ${reminder.id} (${reminder.agentId}): ${field} differs`);
      }
    }
  }
  return { checked: routines.length + oneShots.length, movedOn, problems };
}

/** True when two recurrences hold the same values; jsonb does not keep key order. */
function sameRecurrence(a: Recurrence | null, b: Recurrence): boolean {
  const sorted = (value: Recurrence | null) => (value === null ? "null" : JSON.stringify(Object.fromEntries(Object.entries(value).sort(([x], [y]) => x.localeCompare(y)))));
  return sorted(a) === sorted(b);
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

/** The plan as one line per row, every field but the note's text, which is its length and hash. */
export function planLines(plan: PlannedReminder[]): string[] {
  const iso = (at: Date | null) => at?.toISOString() ?? "-";
  return [
    "source\tstatus\tid\tagent\ttitle\tcadence\tnext_run_at\tlast_run_at\tlast_job_id\tactive\tjob_id\truns\tcreated_at\tnote_chars\tnote_sha256\tnote_head\tproblem",
    ...plan.map(({ source, status, problem, row }) =>
      [
        source,
        status,
        row.id,
        row.agentId,
        row.title ?? "-",
        row.recurrence === null ? "once" : `${row.recurrence.times?.join(",")} ${row.recurrence.days?.join(",") ?? "daily"}`,
        iso(row.nextRunAt),
        iso(row.lastRunAt),
        row.lastJobId ?? "-",
        String(row.active),
        row.jobId ?? "-",
        String(row.runs),
        iso(row.createdAt),
        String(row.note.length),
        hash(row.note),
        row.note.replace(/\s+/g, " ").slice(0, 50),
        problem ?? "",
      ].join("\t"),
    ),
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { client, db } = createDb(loadConfig().env.databaseUrl);
  try {
    const args = new Set(process.argv.slice(2));
    if (args.has("--apply")) {
      console.log(JSON.stringify(await applyUnification(db)));
    }
    if (args.has("--apply") || args.has("--verify")) {
      const result = await verifyUnification(db);
      console.log(JSON.stringify(result, null, 1));
      if (result.problems.length > 0) {
        process.exitCode = 1;
      }
    } else {
      const plan = await planUnification(db);
      if (args.has("--json")) {
        console.log(JSON.stringify(plan, null, 1));
      } else {
        console.log(planLines(plan).join("\n"));
      }
      const count = (status: string) => plan.filter((entry) => entry.status === status).length;
      console.error(`dry run: ${plan.length} legacy rows (routines ${plan.filter((e) => e.source === "routine").length}, reminders ${plan.filter((e) => e.source === "reminder").length}); new ${count("new")}, present ${count("present")}, conflict ${count("conflict")}`);
    }
  } finally {
    await client.end();
  }
}
