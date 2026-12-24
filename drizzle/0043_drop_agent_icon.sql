-- Agent icons are gone: clients show the agent's name, so the column and its catalogue are removed.

ALTER TABLE "agents" DROP COLUMN "icon";
