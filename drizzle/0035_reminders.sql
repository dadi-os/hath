-- Reminders, phase A: routines and reminders become one concept, a reminder (see
-- src/runtime/reminders.ts): one-shot when `recurrence` is null, recurring otherwise; `job_id` set
-- continues that job on each firing, null opens a fresh job with no requester. The table is
-- `reminders_v2` while the legacy `routines` and `reminders` tables are kept untouched, so this
-- release can roll back to the previous image. `src/db/unify-reminders.ts` copies the legacy rows
-- in (ids kept); migration 0036 drops the legacy tables and renames this one `reminders`.

CREATE TABLE "reminders_v2" (
	"id" uuid PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"title" text,
	"note" text NOT NULL,
	"recurrence" jsonb,
	"runs" integer DEFAULT 0 NOT NULL,
	"job_id" uuid,
	"next_run_at" timestamp with time zone NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_job_id" uuid,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reminders_v2_title_check" CHECK ("reminders_v2"."title" IS NULL OR length("reminders_v2"."title") > 0),
	CONSTRAINT "reminders_v2_runs_check" CHECK ("reminders_v2"."runs" >= 0)
);
--> statement-breakpoint
ALTER TABLE "reminders_v2" ADD CONSTRAINT "reminders_v2_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "reminders_v2" ADD CONSTRAINT "reminders_v2_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "reminders_v2_agent_title_idx" ON "reminders_v2" USING btree ("agent_id","title") WHERE "reminders_v2"."title" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "reminders_v2_next_run_at_idx" ON "reminders_v2" USING btree ("next_run_at") WHERE "reminders_v2"."active";
--> statement-breakpoint
CREATE INDEX "reminders_v2_job_id_idx" ON "reminders_v2" USING btree ("job_id");
