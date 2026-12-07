import { inArray, lt } from "drizzle-orm";
import {
  asSourceDb,
  pruneCutoff,
  SyncRunRepo,
  type OrphanPruneResult,
  type PruneResult,
  type SourceDatabase,
  type SourceDbInput,
} from "@repo/source";
import { chatRateLimits, sessions, verifications } from "./pg";

export const RATE_LIMIT_RETENTION_DAYS = 2;
/** 19:00 UTC corresponds to 03:00 Asia/Shanghai, a quiet window for deep sweeps. */
export const DEEP_CLEANUP_UTC_HOUR = 19;
const DEFAULT_BATCH_SIZE = 500;

export type CleanupDb = Pick<SourceDatabase["db"], "select" | "delete">;

export type RuntimeCleanupResult = {
  chatRateLimits: number;
  sessions: number;
  verifications: number;
};

export type MaintenanceResult = {
  recoveredRuns: number;
  prunedRuns: PruneResult | null;
  orphans: OrphanPruneResult | null;
  runtime: RuntimeCleanupResult | null;
};

async function deleteInBatches<Row>(
  batchSize: number,
  selectBatch: (limit: number) => Promise<Row[]>,
  deleteBatch: (rows: Row[]) => Promise<unknown>,
): Promise<number> {
  let total = 0;
  while (true) {
    const rows = await selectBatch(batchSize);
    if (rows.length === 0) break;
    await deleteBatch(rows);
    total += rows.length;
    if (rows.length < batchSize) break;
  }
  return total;
}

export function shouldRunDeepCleanup(now: Date = new Date()): boolean {
  return now.getUTCHours() === DEEP_CLEANUP_UTC_HOUR;
}

/**
 * Deletes expired sliding-window rate-limit rows and expired Better Auth
 * session/verification records in small batches to avoid long table locks.
 */
export async function cleanupRuntimeTables(
  db: CleanupDb,
  options: { now?: Date; rateLimitRetentionDays?: number; batchSize?: number } = {},
): Promise<RuntimeCleanupResult> {
  const now = options.now ?? new Date();
  const rateLimitCutoff = pruneCutoff(
    options.rateLimitRetentionDays ?? RATE_LIMIT_RETENTION_DAYS,
    now,
  );
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);

  const deletedRateLimits = await deleteInBatches(
    batchSize,
    (limit) =>
      db
        .select({ key: chatRateLimits.key })
        .from(chatRateLimits)
        .where(lt(chatRateLimits.updatedAt, rateLimitCutoff))
        .limit(limit),
    (rows) =>
      db
        .delete(chatRateLimits)
        .where(inArray(chatRateLimits.key, rows.map((row) => row.key))),
  );

  const deletedSessions = await deleteInBatches(
    batchSize,
    (limit) =>
      db
        .select({ id: sessions.id })
        .from(sessions)
        .where(lt(sessions.expiresAt, now))
        .limit(limit),
    (rows) =>
      db
        .delete(sessions)
        .where(inArray(sessions.id, rows.map((row) => row.id))),
  );

  const deletedVerifications = await deleteInBatches(
    batchSize,
    (limit) =>
      db
        .select({ id: verifications.id })
        .from(verifications)
        .where(lt(verifications.expiresAt, now))
        .limit(limit),
    (rows) =>
      db
        .delete(verifications)
        .where(inArray(verifications.id, rows.map((row) => row.id))),
  );

  return {
    chatRateLimits: deletedRateLimits,
    sessions: deletedSessions,
    verifications: deletedVerifications,
  };
}

/**
 * Runs hourly lightweight run recovery/pruning and, during the daily off-peak
 * window (or when forced), deep orphan and runtime-table sweeps. Errors are
 * isolated per phase so cleanup never blocks content sync scheduling.
 */
export async function runScheduledMaintenance(
  input: SourceDbInput,
  options: { now?: Date; forceDeep?: boolean } = {},
): Promise<MaintenanceResult> {
  const now = options.now ?? new Date();
  const sourceDb = asSourceDb(input);
  const repo = new SyncRunRepo(sourceDb);

  let recoveredRuns = 0;
  let prunedRuns: PruneResult | null = null;
  let orphans: OrphanPruneResult | null = null;
  let runtime: RuntimeCleanupResult | null = null;

  try {
    recoveredRuns = await repo.recoverStaleRuns();
  } catch (error) {
    console.error("Scheduled stale run recovery failed", error);
  }

  try {
    prunedRuns = await repo.pruneRunsBefore(pruneCutoff(undefined, now));
  } catch (error) {
    console.error("Scheduled run prune failed", error);
  }

  if (options.forceDeep || shouldRunDeepCleanup(now)) {
    try {
      orphans = await repo.pruneOrphans();
    } catch (error) {
      console.error("Scheduled orphan prune failed", error);
    }

    try {
      runtime = await cleanupRuntimeTables(sourceDb.db, { now });
    } catch (error) {
      console.error("Scheduled runtime cleanup failed", error);
    }
  }

  return { recoveredRuns, prunedRuns, orphans, runtime };
}
