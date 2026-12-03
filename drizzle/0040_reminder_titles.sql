-- A reminder's title is what it is called, not a handle: it need not be unique, and a reminder is
-- addressed by its id. The unique index on (agent_id, title) goes, and the handle-style titles the
-- agents wrote ("x-replies", "reddit-sprint-1310") become proper titles in the reminders, in the
-- `reminder` messages their firings left (messages.reminder_title) and in the activity rows that
-- name them, matched by agent and old title. No query needs title lookup, so no plain index
-- replaces it. Rows with any other title are untouched, and a database with none of these titles
-- changes nothing. Each changed row's old title is first copied into a *_backup_20261203 table,
-- keyed by row id, which restores it (reminder-titles/rollback.sql).

DROP INDEX "reminders_agent_title_idx";
--> statement-breakpoint
CREATE TEMP TABLE "reminder_title_map" ("agent_id" text NOT NULL, "old_title" text NOT NULL, "new_title" text NOT NULL) ON COMMIT DROP;
--> statement-breakpoint
INSERT INTO "reminder_title_map" VALUES
	('cse-431-specialist', 'daily-7pm-due-check', 'CSE 431 daily due check'),
	('education-specialist', 'nightly-assignment-check', 'Nightly assignment check'),
	('finance-specialist', 'college-expenses-sheet-weekly', 'Weekly college expenses sheet update'),
	('finance-specialist', 'scheduled-payments-check', 'Scheduled payments check'),
	('finance-specialist', 'venmo-balance-check', 'Venmo balance check'),
	('fliks-gg-project-manager', 'outreach-list-refresh', 'Outreach list refresh'),
	('fliks-gg-project-manager', 'reddit-post-queue', 'Post the Reddit queue'),
	('fliks-gg-project-manager', 'reddit-sprint', 'Reddit sprint'),
	('fliks-gg-project-manager', 'reddit-sprint-1310', 'Reddit sprint'),
	('fliks-gg-project-manager', 'reddit-sprint-1940', 'Reddit sprint'),
	('fliks-gg-project-manager', 'reddit-tally', 'Reddit tally'),
	('fliks-gg-project-manager', 'short-form-plan-thu', 'Thursday short-form plan'),
	('fliks-gg-project-manager', 'short-form-plan-tue', 'Tuesday short-form plan'),
	('fliks-gg-project-manager', 'short-form-research-refresh', 'Short-form research refresh'),
	('fliks-gg-project-manager', 'weekly-content-batch', 'Weekly content batch'),
	('fliks-gg-project-manager', 'x-account-stats', 'X account stats'),
	('fliks-gg-project-manager', 'x-feed-tuning', 'X feed tuning'),
	('fliks-gg-project-manager', 'x-inbox', 'X mentions check'),
	('fliks-gg-project-manager', 'x-post', 'X posts'),
	('fliks-gg-project-manager', 'x-post-1130', 'X posts'),
	('fliks-gg-project-manager', 'x-post-1430', 'X posts'),
	('fliks-gg-project-manager', 'x-post-1800', 'X posts'),
	('fliks-gg-project-manager', 'x-replies', 'X replies'),
	('fliks-gg-project-manager', 'x-replies-0930', 'X replies'),
	('fliks-gg-project-manager', 'x-replies-1330', 'X replies'),
	('fliks-gg-project-manager', 'x-replies-1730', 'X replies'),
	('fliks-gg-project-manager', 'x-replies-2030', 'X replies'),
	('ibio-150-specialist', 'ibio-150-7pm-due-check', 'IBIO 150 daily due check');
--> statement-breakpoint
CREATE TABLE "reminders_titles_backup_20261203" AS
	SELECT r."id", r."title" FROM "reminders" r JOIN "reminder_title_map" m ON m."agent_id" = r."agent_id" AND m."old_title" = r."title";
--> statement-breakpoint
CREATE TABLE "messages_reminder_titles_backup_20261203" AS
	SELECT x."id", x."reminder_title" FROM "messages" x JOIN "reminder_title_map" m ON m."agent_id" = x."to_agent_id" AND m."old_title" = x."reminder_title" WHERE x."kind" = 'reminder';
--> statement-breakpoint
CREATE TABLE "agent_activity_reminder_titles_backup_20261203" AS
	SELECT a."id", a."subject" FROM "agent_activity" a JOIN "reminder_title_map" m ON m."agent_id" = a."agent_id" AND m."old_title" = a."subject" WHERE a."kind" = 'reminder';
--> statement-breakpoint
UPDATE "reminders" r SET "title" = m."new_title" FROM "reminder_title_map" m WHERE m."agent_id" = r."agent_id" AND m."old_title" = r."title";
--> statement-breakpoint
UPDATE "messages" x SET "reminder_title" = m."new_title" FROM "reminder_title_map" m WHERE m."agent_id" = x."to_agent_id" AND m."old_title" = x."reminder_title" AND x."kind" = 'reminder';
--> statement-breakpoint
UPDATE "agent_activity" a SET "subject" = m."new_title" FROM "reminder_title_map" m WHERE m."agent_id" = a."agent_id" AND m."old_title" = a."subject" AND a."kind" = 'reminder';
