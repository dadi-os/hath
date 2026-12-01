-- Reminders, phase B: the legacy routines and reminders tables go, reminders_v2 becomes
-- `reminders`, jobs.routine_id becomes reminder_id, and activity rows of kind `routine` become
-- `reminder`. Their rows were copied in by src/db/unify-reminders.ts (ids kept) and checked
-- against the backup in the workspace (planner-ui-2026-11-15/reminders-backup-2026-12-01/). The
-- guard fails this boot's migration if the legacy tables still hold rows that are not in
-- reminders_v2 by id and were not fired since: run the unification first.

DO $$
DECLARE
	missing text;
BEGIN
	SELECT string_agg(r.id::text, ', ') INTO missing
	FROM "routines" r
	WHERE NOT EXISTS (SELECT 1 FROM "reminders_v2" v WHERE v.id = r.id);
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
