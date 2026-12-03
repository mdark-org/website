CREATE TABLE `run_datasources` (
	`sync_run_id` integer NOT NULL,
	`datasource_id` integer NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
-- Rows written before the hash existed keep a unique placeholder so the
-- column can become NOT NULL; the next sync replaces them with real snapshots.
UPDATE `datasources` SET `snapshot_hash` = 'legacy:' || `id` WHERE `snapshot_hash` IS NULL;--> statement-breakpoint
INSERT INTO `run_datasources` (`sync_run_id`, `datasource_id`, `sort_order`)
SELECT `sync_run_id`, `id`, `sort_order` FROM `datasources`
WHERE `sync_run_id` IS NOT NULL;--> statement-breakpoint
-- Point refs and links at the oldest snapshot of each (slug, hash) pair.
UPDATE `page_ref` SET `datasource_id` = (
	SELECT MIN(k.`id`) FROM `datasources` k, `datasources` d
	WHERE d.`id` = `page_ref`.`datasource_id` AND k.`slug` = d.`slug` AND k.`snapshot_hash` = d.`snapshot_hash`
);--> statement-breakpoint
UPDATE `run_datasources` SET `datasource_id` = (
	SELECT MIN(k.`id`) FROM `datasources` k, `datasources` d
	WHERE d.`id` = `run_datasources`.`datasource_id` AND k.`slug` = d.`slug` AND k.`snapshot_hash` = d.`snapshot_hash`
);--> statement-breakpoint
DELETE FROM `datasources`
WHERE `id` NOT IN (SELECT MIN(`id`) FROM `datasources` GROUP BY `slug`, `snapshot_hash`);--> statement-breakpoint
-- Runs shared refs before this migration; keep one row per (datasource, url).
DELETE FROM `page_ref`
WHERE `rowid` NOT IN (SELECT MIN(`rowid`) FROM `page_ref` GROUP BY `datasource_id`, `url`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_datasources` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`slug` text NOT NULL,
	`snapshot_hash` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`icon` text,
	`mounted_path` text NOT NULL,
	`tree` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_datasources`(`id`, `slug`, `name`, `description`, `icon`, `mounted_path`, `tree`, `snapshot_hash`)
SELECT `id`, `slug`, `name`, `description`, `icon`, `mounted_path`, `tree`, `snapshot_hash` FROM `datasources`;--> statement-breakpoint
DROP TABLE `datasources`;--> statement-breakpoint
ALTER TABLE `__new_datasources` RENAME TO `datasources`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
DROP INDEX IF EXISTS `page_ref_run_url`;--> statement-breakpoint
DROP INDEX IF EXISTS `datasource_slug_run_index`;--> statement-breakpoint
CREATE UNIQUE INDEX `datasource_slug_hash_index` ON `datasources` (`slug`,`snapshot_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `page_ref_datasource_url` ON `page_ref` (`datasource_id`,`url`);--> statement-breakpoint
CREATE INDEX `page_ref_datasource_date_url` ON `page_ref` (`datasource_id`,`published_at`,`url`);--> statement-breakpoint
CREATE UNIQUE INDEX `run_datasources_run_datasource` ON `run_datasources` (`sync_run_id`,`datasource_id`);--> statement-breakpoint
CREATE INDEX `run_datasources_datasource` ON `run_datasources` (`datasource_id`);--> statement-breakpoint
CREATE INDEX `run_datasources_run_order` ON `run_datasources` (`sync_run_id`,`sort_order`);--> statement-breakpoint
ALTER TABLE `page_ref` DROP COLUMN `sync_run_id`;
