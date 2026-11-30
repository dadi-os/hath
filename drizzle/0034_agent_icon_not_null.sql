-- Agent icons, phase B: every agent has an icon from the catalogue in src/agent-icon.ts. The guard
-- fails this boot's migration, naming the agents, if any row still has none: nothing is backfilled or
-- defaulted here, because an icon is an agent's own choice. Set each one by hand, then boot again.

DO $$
DECLARE
  missing text;
BEGIN
  SELECT string_agg("id", ', ' ORDER BY "id") INTO missing FROM "agents" WHERE "icon" IS NULL;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'migration 0034 needs every agent to have an icon, but these have none: %', missing;
  END IF;
END
$$;
--> statement-breakpoint
ALTER TABLE "agents" ALTER COLUMN "icon" SET NOT NULL;
