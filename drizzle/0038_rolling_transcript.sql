-- One rolling transcript per agent: jobs, message statuses, answer-by and wake reasons go, and a
-- wake becomes a run (src/runtime/engine.ts). Every value this drops is first copied into a
-- *_backup_20261201 table, keyed by its row's id, so nothing is lost (a reminder firing's old
-- kind and text included); no row of messages,
-- agent_logs, agent_activity, helper_steers, reminders or watches is deleted.

CREATE TABLE "jobs_backup_20261201" AS SELECT * FROM "jobs";
--> statement-breakpoint
CREATE TABLE "messages_jobs_backup_20261201" AS
	SELECT "id", "kind", "status", "job_id", "sent_by", "wake_id" FROM "messages"
	WHERE "job_id" IS NOT NULL OR "status" IS NOT NULL OR "sent_by" IS NOT NULL OR "wake_id" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "agent_logs_jobs_backup_20261201" AS SELECT "id", "job_id" FROM "agent_logs" WHERE "job_id" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "agent_activity_jobs_backup_20261201" AS SELECT "id", "job_id" FROM "agent_activity" WHERE "job_id" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "helper_steers_jobs_backup_20261201" AS SELECT "task", "job_id" FROM "helper_steers" WHERE "job_id" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "reminders_jobs_backup_20261201" AS
	SELECT "id", "job_id", "last_job_id" FROM "reminders" WHERE "job_id" IS NOT NULL OR "last_job_id" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "watches_jobs_backup_20261201" AS SELECT "agent_id", "job_id" FROM "watches" WHERE "job_id" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "wakes_reasons_backup_20261201" AS SELECT "id", "reason_kind", "reason_ref" FROM "wakes";
--> statement-breakpoint
-- A reminder's firing is now a message of kind `reminder`, titled, whose text is the reminder's
-- note. Each old firing (the self-notice that opened a schedule wake, or one in a reminder's own
-- words) becomes one: its title comes from the reminder or the title its text quotes, a "[Reminder
-- …] " label is cut from its text, and a cadence's "Your reminder … fired" line becomes the note it
-- stood for while the reminder exists. The old kind and text are kept in the backup.
CREATE TABLE "messages_reminders_backup_20261201" AS
	SELECT DISTINCT ON (m."id") m."id", m."kind", m."content", r."title", r."note"
	FROM "messages" m
	LEFT JOIN "wakes" w ON w."opened_by_message_id" = m."id" AND w."reason_kind" = 'schedule'
	LEFT JOIN "reminders" r ON r."id"::text = w."reason_ref"
	WHERE m."kind" = 'notice' AND m."from_agent_id" = m."to_agent_id"
		AND (w."id" IS NOT NULL OR m."content" ~ '^(\[Reminder[] ,"]|Your (reminder|routine) ")')
	ORDER BY m."id", r."title" NULLS LAST;
--> statement-breakpoint
ALTER TABLE "messages" DROP CONSTRAINT "messages_kind_check";
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "reminder_title" text;
--> statement-breakpoint
UPDATE "messages" m
SET "kind" = 'reminder',
	"reminder_title" = coalesce(b."title", substring(b."content" from '^(?:\[Reminder[^]"]*|Your (?:reminder|routine)) "([^"]+)"')),
	"content" = CASE
		WHEN b."content" ~ '^\[Reminder' THEN coalesce(nullif(regexp_replace(b."content", '^\[Reminder[^]]*\] ?', ''), ''), b."content")
		WHEN b."note" IS NOT NULL THEN b."note"
		ELSE b."content"
	END
FROM "messages_reminders_backup_20261201" b
WHERE m."id" = b."id";
--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_kind_check" CHECK ("messages"."kind" IN ('message', 'notice', 'reminder', 'utterance'));
--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_reminder_title_check" CHECK ("messages"."reminder_title" IS NULL OR "messages"."kind" = 'reminder');
--> statement-breakpoint
-- A message an agent sent Ankur belongs to the sender's run, which was the wake open when it was written.
UPDATE "messages" m
SET "wake_id" = (
	SELECT w."id" FROM "wakes" w
	WHERE w."agent_id" = m."from_agent_id" AND w."started_at" <= m."created_at" AND (w."ended_at" IS NULL OR w."ended_at" >= m."created_at")
	ORDER BY w."started_at" DESC
	LIMIT 1
)
WHERE m."from_agent_id" IS NOT NULL AND m."to_agent_id" IS NULL AND m."wake_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "reminders" DROP COLUMN "job_id";
--> statement-breakpoint
ALTER TABLE "reminders" DROP COLUMN "last_job_id";
--> statement-breakpoint
DROP TABLE "jobs";
--> statement-breakpoint
ALTER TABLE "messages" DROP COLUMN "job_id";
--> statement-breakpoint
ALTER TABLE "messages" DROP COLUMN "status";
--> statement-breakpoint
ALTER TABLE "messages" DROP COLUMN "sent_by";
--> statement-breakpoint
ALTER TABLE "agent_logs" DROP COLUMN "job_id";
--> statement-breakpoint
ALTER TABLE "agent_activity" DROP COLUMN "job_id";
--> statement-breakpoint
ALTER TABLE "helper_steers" DROP COLUMN "job_id";
--> statement-breakpoint
ALTER TABLE "watches" DROP COLUMN "job_id";
--> statement-breakpoint
ALTER TABLE "wakes" DROP COLUMN "reason_kind";
--> statement-breakpoint
ALTER TABLE "wakes" DROP COLUMN "reason_ref";
--> statement-breakpoint
ALTER TABLE "wakes" RENAME TO "runs";
--> statement-breakpoint
DO $$
DECLARE
	c record;
BEGIN
	FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = '"runs"'::regclass AND conname LIKE 'wakes\_%' LOOP
		EXECUTE format('ALTER TABLE "runs" RENAME CONSTRAINT %I TO %I', c.conname, 'runs_' || substr(c.conname, 7));
	END LOOP;
	FOR c IN SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'runs' AND indexname LIKE 'wakes\_%' LOOP
		EXECUTE format('ALTER INDEX %I RENAME TO %I', c.indexname, 'runs_' || substr(c.indexname, 7));
	END LOOP;
END
$$;
--> statement-breakpoint
ALTER TABLE "agent_logs" RENAME COLUMN "wake_id" TO "run_id";
--> statement-breakpoint
ALTER INDEX IF EXISTS "agent_logs_wake_id_idx" RENAME TO "agent_logs_run_id_idx";
--> statement-breakpoint
ALTER TABLE "messages" RENAME COLUMN "wake_id" TO "run_id";
--> statement-breakpoint
ALTER INDEX IF EXISTS "messages_wake_id_idx" RENAME TO "messages_run_id_idx";
