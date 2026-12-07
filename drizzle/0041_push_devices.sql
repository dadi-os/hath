-- Phones that take push notifications: the APNs device token each app registered and the APNs host
-- (sandbox or production) that issued it. A new table; nothing existing changes.

CREATE TABLE "push_devices" (
	"token" text PRIMARY KEY NOT NULL,
	"environment" text NOT NULL,
	"name" text NOT NULL,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_devices_environment_check" CHECK ("push_devices"."environment" IN ('sandbox', 'production'))
);
