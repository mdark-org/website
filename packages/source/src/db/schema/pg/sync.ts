import { index, integer, jsonb, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import type { Folder } from "../../../types";
import { mdarkSchema } from "./namespace";

export const syncRun = mdarkSchema.table(
  "sync_runs",
  {
    id: serial("id").primaryKey(),
    baseRunId: integer("base_run_id"),
    datasourceIds: jsonb("datasource_ids").$type<string[]>().notNull(),
    status: text("status", { enum: ["queued", "running", "succeeded", "unchanged", "failed"] }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    error: text("error"),
  },
  (t) => [index("sync_runs_status_created").on(t.status, t.createdAt)],
);

// Immutable datasource snapshot, shared by every run that links it. The hash
// covers metadata, tree and refs, so equal hashes mean equal content.
export const datasource = mdarkSchema.table(
  "datasources",
  {
    id: serial("id").primaryKey(),
    slug: text("slug").notNull(),
    snapshotHash: text("snapshot_hash").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    icon: text("icon"),
    mountedPath: text("mounted_path").notNull(),
    tree: jsonb("tree").$type<Folder>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("datasource_slug_hash_index").on(t.slug, t.snapshotHash)],
);

// A run's manifest: the datasource snapshots it publishes.
export const runDatasource = mdarkSchema.table(
  "run_datasources",
  {
    syncRunId: integer("sync_run_id").notNull(),
    datasourceId: integer("datasource_id").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
  },
  (t) => [
    uniqueIndex("run_datasources_run_datasource").on(t.syncRunId, t.datasourceId),
    index("run_datasources_datasource").on(t.datasourceId),
    index("run_datasources_run_order").on(t.syncRunId, t.sortOrder),
  ],
);

// Current published content run and its matching AI Search slot.
export const sourceHeads = mdarkSchema.table("source_heads", {
  id: text("id").notNull().primaryKey(),
  syncRunId: integer("sync_run_id"),
  searchSlot: text("search_slot"),
  publishedAt: timestamp("published_at", { withTimezone: true }),
});
