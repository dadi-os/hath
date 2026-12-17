-- `notice` was one catch-all kind for everything hath told an agent. It splits into four: a
-- helper's report (helper_result), the result of an async tool call or its loss (tool_result), a
-- wait that timed out (watch) and work that stopped, on an error or a restart (failure). Each
-- notice row is mapped by what its content opens with; the shapes are the ones rewake.ts,
-- helper-reports.ts, async.ts, watches.ts, engine.ts and recovery.ts write, and a row of an older
-- shape (anything else) becomes tool_result. Each row's old kind is first copied into
-- messages_notice_backup_20261217, keyed by row id.
-- BRIDGE: the content-matching mapping and the backup table exist only for this migration.
-- Removal: once Ankur has confirmed the threads read right after the rollout, drop
-- messages_notice_backup_20261217 (tracked in README, Persistence).

CREATE TABLE "messages_notice_backup_20261217" AS
	SELECT "id", "kind" FROM "messages" WHERE "kind" = 'notice';
--> statement-breakpoint
ALTER TABLE "messages" DROP CONSTRAINT "messages_kind_check";
--> statement-breakpoint
UPDATE "messages" SET "kind" = CASE
	WHEN "content" LIKE 'Hath restarted while you were working%' OR "content" LIKE '% stopped before finishing because of an error:%' THEN 'failure'
	WHEN "content" LIKE 'Result of % (%' THEN 'tool_result'
	WHEN "content" LIKE 'Your wait timed out%' THEN 'watch'
	WHEN "content" LIKE 'Helper %' OR "content" LIKE 'Browser helper %' THEN 'helper_result'
	ELSE 'tool_result'
END
WHERE "kind" = 'notice';
--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_kind_check" CHECK ("kind" IN ('message', 'helper_result', 'tool_result', 'watch', 'failure', 'reminder', 'utterance'));
