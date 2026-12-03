import type {Folder} from "../../types";
import {integer, sqliteTable, text, foreignKey, index, uniqueIndex} from "drizzle-orm/sqlite-core";


export const syncRun = sqliteTable('sync_runs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  baseRunId: integer('base_run_id'),
  datasourceIds: text('datasource_ids', { mode: 'json' }).$type<string[]>().notNull(),
  status: text('status', { enum: ['queued', 'running', 'succeeded', 'unchanged', 'failed'] }).notNull(),
  createdAt: integer('created_at', {mode: 'timestamp'}).notNull().defaultNow(),
  startedAt: integer('started_at', {mode: 'timestamp'}),
  finishedAt: integer('finished_at', {mode: 'timestamp'}),
  error: text('error'),
}, (t) => [
  index('sync_runs_status_created').on(t.status, t.createdAt)
])


// Immutable datasource snapshot, shared by every run that links it. The hash
// covers metadata, tree and refs, so equal hashes mean equal content.
export const datasource = sqliteTable('datasources', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  slug: text('slug').notNull(),
  snapshotHash: text('snapshot_hash').notNull(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  icon: text('icon'),
  mountedPath: text('mounted_path').notNull(),
  tree: text('tree', { mode: 'json' }).$type<Folder>(),
  createdAt: integer('created_at', {mode: 'timestamp'}).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('datasource_slug_hash_index').on(t.slug, t.snapshotHash),
])


// A run's manifest: the datasource snapshots it publishes.
export const runDatasource = sqliteTable('run_datasources', {
  syncRunId: integer('sync_run_id').notNull(),
  datasourceId: integer('datasource_id').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
}, (t) => [
  uniqueIndex('run_datasources_run_datasource').on(t.syncRunId, t.datasourceId),
  index('run_datasources_datasource').on(t.datasourceId),
  index('run_datasources_run_order').on(t.syncRunId, t.sortOrder),
])


// Current published content run and its matching AI Search slot.
export const sourceHeads = sqliteTable('source_heads', {
  id: text('id').notNull().primaryKey(),
  syncRunId: integer('sync_run_id'),
  searchSlot: text('search_slot'),
  publishedAt: integer('published_at', {mode: 'timestamp'}),
})
