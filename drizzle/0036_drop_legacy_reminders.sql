-- Reminders, phase B: the legacy routines and reminders tables go, reminders_v2 becomes
-- `reminders`, jobs.routine_id becomes reminder_id, activity rows of kind `routine` become
-- `reminder`, and recurrences lose until, between and month_days, which no reminder used. The
-- legacy rows were copied in with their ids (src/db/unify-reminders.ts, at 1944830), routines
-- with one note at several times were then folded into one reminder, and both steps were checked
-- against the backup in the workspace (planner-ui-2026-11-15/reminders-backup-2026-12-01/). The
-- guards fail this boot's migration if a legacy row has no counterpart, or a recurrence uses a
-- dropped key.

DO $$
DECLARE
	missing text;
BEGIN
	SELECT string_agg(r.id::text, ', ') INTO missing
	FROM "routines" r
	WHERE NOT EXISTS (SELECT 1 FROM "reminders_v2" v WHERE v.id = r.id OR (v.agent_id = r.agent_id AND v.note = r.procedure));
	IF missing IS NOT NULL THEN
		RAISE EXCEPTION 'migration 0036 needs every legacy routine unified into reminders_v2 first (src/db/unify-reminders.ts --apply, at 1944830); missing: %', missing;
	END IF;
	SELECT string_agg(m.id::text, ', ') INTO missing
	FROM "reminders" m
	WHERE m.run_at > now() AND NOT EXISTS (SELECT 1 FROM "reminders_v2" v WHERE v.id = m.id);
	IF missing IS NOT NULL THEN
		RAISE EXCEPTION 'migration 0036 needs every pending legacy reminder unified into reminders_v2 first; missing: %', missing;
	END IF;
END
$$;
--> statement-breakpoint
DROP TABLE "routines";
--> statement-breakpoint
DROP TABLE "reminders";
--> statement-breakpoint
ALTER TABLE "reminders_v2" RENAME TO "reminders";
--> statement-breakpoint
DO $$
DECLARE
	c record;
BEGIN
	FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = '"reminders"'::regclass AND conname LIKE 'reminders\_v2\_%' LOOP
		EXECUTE format('ALTER TABLE "reminders" RENAME CONSTRAINT %I TO %I', c.conname, 'reminders_' || substr(c.conname, 14));
	END LOOP;
	FOR c IN SELECT indexname FROM pg_indexes WHERE tablename = 'reminders' AND indexname LIKE 'reminders\_v2\_%' LOOP
		EXECUTE format('ALTER INDEX %I RENAME TO %I', c.indexname, 'reminders_' || substr(c.indexname, 14));
	END LOOP;
END
$$;
--> statement-breakpoint
ALTER TABLE "jobs" RENAME COLUMN "routine_id" TO "reminder_id";
--> statement-breakpoint
UPDATE "agent_activity" SET "kind" = 'reminder' WHERE "kind" = 'routine';
--> statement-breakpoint
ALTER TABLE "agent_activity" DROP CONSTRAINT "agent_activity_kind_check";
--> statement-breakpoint
ALTER TABLE "agent_activity" ADD CONSTRAINT "agent_activity_kind_check" CHECK ("agent_activity"."kind" IN ('site_read', 'store', 'recall_digest', 'send', 'reminder', 'stop'));
--> statement-breakpoint
DO $$
DECLARE
	used text;
BEGIN
	SELECT string_agg("id"::text, ', ') INTO used FROM "reminders"
	WHERE "recurrence" IS NOT NULL
		AND (coalesce("recurrence"->'until', 'null') <> 'null' OR coalesce("recurrence"->'between', 'null') <> 'null' OR coalesce("recurrence"->'month_days', 'null') <> 'null' OR "recurrence" ? 'jitter_minutes');
	IF used IS NOT NULL THEN
		RAISE EXCEPTION 'migration 0036 drops until, between, month_days and jitter from recurrences, but these reminders use them: %', used;
	END IF;
END
$$;
--> statement-breakpoint
UPDATE "reminders" SET "recurrence" = "recurrence" - 'until' - 'between' - 'month_days' WHERE "recurrence" IS NOT NULL;
