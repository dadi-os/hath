-- Wait backoff: the count of wait timeouts in a row that found nothing new (src/runtime/wait-backoff.ts).
ALTER TABLE "agents" ADD COLUMN "empty_wait_checks" integer DEFAULT 0 NOT NULL;
