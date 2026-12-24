-- Links to files and folders on the box are `file://`, not `box://`. Stored text that agents and
-- Ankur wrote holds Markdown link targets `](box://...)`; only that syntax is rewritten, so prose
-- that merely mentions box:// stays. Running it again changes nothing.

UPDATE "messages" SET "content" = replace("content", '](box://', '](file://') WHERE "content" LIKE '%](box://%';
--> statement-breakpoint
UPDATE "messages" SET "reminder_title" = replace("reminder_title", '](box://', '](file://') WHERE "reminder_title" LIKE '%](box://%';
--> statement-breakpoint
UPDATE "reminders" SET "note" = replace("note", '](box://', '](file://') WHERE "note" LIKE '%](box://%';
--> statement-breakpoint
UPDATE "reminders" SET "title" = replace("title", '](box://', '](file://') WHERE "title" LIKE '%](box://%';
--> statement-breakpoint
UPDATE "agents" SET "system_prompt" = replace("system_prompt", '](box://', '](file://') WHERE "system_prompt" LIKE '%](box://%';
--> statement-breakpoint
UPDATE "agents" SET "description" = replace("description", '](box://', '](file://') WHERE "description" LIKE '%](box://%';
--> statement-breakpoint
UPDATE "helper_steers" SET "message" = replace("message", '](box://', '](file://') WHERE "message" LIKE '%](box://%';
--> statement-breakpoint
UPDATE "agent_activity" SET "subject" = replace("subject", '](box://', '](file://'), "digest" = replace("digest", '](box://', '](file://')
WHERE "subject" LIKE '%](box://%' OR "digest" LIKE '%](box://%';
--> statement-breakpoint
UPDATE "agent_logs" SET "payload" = replace("payload"::text, '](box://', '](file://')::jsonb WHERE "payload"::text LIKE '%](box://%';
