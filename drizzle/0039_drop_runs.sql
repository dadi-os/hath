-- Runs go (README, The agent loop): no table, no run_id columns. What runs carried is replaced:
-- a failed or cut stretch of work is an agent_logs row of event `pass_failed` (the thread's failure
-- entry), and `agents.handled_seq` is the newest message to the agent that a finished stretch of
-- work covered, which boot recovery, ask replies and ingest_memory's source text read. Everything
-- this drops is first copied into a *_backup_20261203 table, keyed by row id.

CREATE TABLE "runs_backup_20261203" AS SELECT * FROM "runs";
--> statement-breakpoint
CREATE TABLE "messages_runs_backup_20261203" AS SELECT "id", "run_id" FROM "messages" WHERE "run_id" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE "agent_logs_runs_backup_20261203" AS SELECT "id", "run_id" FROM "agent_logs" WHERE "run_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "agent_logs" DROP CONSTRAINT "agent_logs_event_check";
--> statement-breakpoint
ALTER TABLE "agent_logs" ADD CONSTRAINT "agent_logs_event_check" CHECK ("agent_logs"."event" IN ('response', 'tool_result', 'pass_failed'));
--> statement-breakpoint
-- Each run that ended on an error becomes one pass_failed row at its end, with the run's id.
INSERT INTO "agent_logs" ("id", "agent_id", "event", "payload", "created_at")
SELECT r."id", r."agent_id", 'pass_failed', jsonb_build_object('error', r."error"), r."ended_at"
FROM "runs" r
WHERE r."error" IS NOT NULL AND r."ended_at" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "handled_seq" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- Every message to an agent is handled except those of a run still open (one the restart that
-- runs this migration cut short): boot recovery finds those beyond handled_seq.
UPDATE "agents" a
SET "handled_seq" = coalesce((
	SELECT max(m."seq") FROM "messages" m
	WHERE m."to_agent_id" = a."id"
		AND NOT EXISTS (
			SELECT 1 FROM "runs" r
			WHERE r."agent_id" = a."id" AND r."ended_at" IS NULL AND (m."run_id" = r."id" OR m."created_at" >= r."started_at")
		)
), 0);
--> statement-breakpoint
ALTER TABLE "agent_logs" DROP COLUMN "run_id";
--> statement-breakpoint
ALTER TABLE "messages" DROP COLUMN "run_id";
--> statement-breakpoint
DROP TABLE "runs";
