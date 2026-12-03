CREATE TABLE "mdark"."run_datasources" (
	"sync_run_id" integer NOT NULL,
	"datasource_id" integer NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mdark"."datasources" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
INSERT INTO "mdark"."run_datasources" ("sync_run_id", "datasource_id", "sort_order")
SELECT "sync_run_id", "id", "sort_order" FROM "mdark"."datasources"
WHERE "sync_run_id" IS NOT NULL;--> statement-breakpoint
-- Rows written before the hash existed keep a unique placeholder so the
-- column can become NOT NULL; the next sync replaces them with real snapshots.
UPDATE "mdark"."datasources" SET "snapshot_hash" = 'legacy:' || "id" WHERE "snapshot_hash" IS NULL;--> statement-breakpoint
-- Point refs and links at the oldest snapshot of each (slug, hash) pair.
UPDATE "mdark"."page_ref" r
SET "datasource_id" = k."keep_id"
FROM "mdark"."datasources" d,
     (SELECT "slug", "snapshot_hash", MIN("id") AS "keep_id" FROM "mdark"."datasources" GROUP BY "slug", "snapshot_hash") k
WHERE d."slug" = k."slug" AND d."snapshot_hash" = k."snapshot_hash"
  AND d."id" <> k."keep_id" AND r."datasource_id" = d."id";--> statement-breakpoint
UPDATE "mdark"."run_datasources" rd
SET "datasource_id" = k."keep_id"
FROM "mdark"."datasources" d,
     (SELECT "slug", "snapshot_hash", MIN("id") AS "keep_id" FROM "mdark"."datasources" GROUP BY "slug", "snapshot_hash") k
WHERE d."slug" = k."slug" AND d."snapshot_hash" = k."snapshot_hash"
  AND d."id" <> k."keep_id" AND rd."datasource_id" = d."id";--> statement-breakpoint
DELETE FROM "mdark"."datasources" d
USING (SELECT "slug", "snapshot_hash", MIN("id") AS "keep_id" FROM "mdark"."datasources" GROUP BY "slug", "snapshot_hash") k
WHERE d."slug" = k."slug" AND d."snapshot_hash" = k."snapshot_hash" AND d."id" <> k."keep_id";--> statement-breakpoint
-- Runs shared refs before this migration; keep one row per (datasource, url).
DELETE FROM "mdark"."page_ref" a
USING "mdark"."page_ref" b
WHERE a."ctid" > b."ctid" AND a."datasource_id" = b."datasource_id" AND a."url" = b."url";--> statement-breakpoint
DROP INDEX "mdark"."page_ref_run_url";--> statement-breakpoint
DROP INDEX "mdark"."page_ref_run_date_url";--> statement-breakpoint
DROP INDEX "mdark"."page_ref_run_ds_date_url";--> statement-breakpoint
DROP INDEX "mdark"."datasource_slug_run_index";--> statement-breakpoint
ALTER TABLE "mdark"."datasources" DROP COLUMN "sort_order";--> statement-breakpoint
ALTER TABLE "mdark"."datasources" DROP COLUMN "sync_run_id";--> statement-breakpoint
ALTER TABLE "mdark"."page_ref" DROP COLUMN "sync_run_id";--> statement-breakpoint
ALTER TABLE "mdark"."datasources" ALTER COLUMN "snapshot_hash" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "page_ref_datasource_url" ON "mdark"."page_ref" ("datasource_id","url");--> statement-breakpoint
CREATE INDEX "page_ref_datasource_date_url" ON "mdark"."page_ref" ("datasource_id","published_at","url");--> statement-breakpoint
CREATE UNIQUE INDEX "datasource_slug_hash_index" ON "mdark"."datasources" ("slug","snapshot_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "run_datasources_run_datasource" ON "mdark"."run_datasources" ("sync_run_id","datasource_id");--> statement-breakpoint
CREATE INDEX "run_datasources_datasource" ON "mdark"."run_datasources" ("datasource_id");--> statement-breakpoint
CREATE INDEX "run_datasources_run_order" ON "mdark"."run_datasources" ("sync_run_id","sort_order");
