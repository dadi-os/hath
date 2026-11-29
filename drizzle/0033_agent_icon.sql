-- Agent icons, phase A: every agent shows an icon an agent chose from the catalogue in
-- src/agent-icon.ts (spawn_agent requires one; modify_agent_prompt changes it). Nullable for the
-- agents made before icons, until scripts/backfill-agent-icons.ts has given each one its own and a
-- later migration makes the column NOT NULL. No check constraint: the catalogue grows in code and is
-- validated where an icon is set.

ALTER TABLE "agents" ADD COLUMN "icon" text;
