CREATE TABLE IF NOT EXISTS "mdark"."chat_rate_limits" (
	"key" text PRIMARY KEY,
	"hits" double precision[] DEFAULT '{}'::double precision[] NOT NULL,
	"blocked" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_rate_limits_updated_idx" ON "mdark"."chat_rate_limits" ("updated_at");