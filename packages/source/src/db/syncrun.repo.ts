import { and, desc, eq, inArray, lt, ne, notExists, notInArray, or, sql } from 'drizzle-orm'
import { asSourceDb, type SourceDatabase, type SourceDbInput } from './index'
import { CHUNKER_VERSION } from '../sync/chunks'
import { chunk } from '../utils/chunk'
import type { DB, syncRun } from './schema'

export const SOURCE_HEAD_ID = 'current'

/** Published succeeded runs older than this are pruned (protecting head + latest runs). */
export const PRUNE_RETENTION_DAYS = 7

/** Failed and unchanged runs are pruned sooner since they hold no unique published snapshot. */
export const PRUNE_TRANSIENT_RETENTION_DAYS = 1

/** Unreferenced embeddings survive this long after creation to avoid racing with in-flight indexing. */
export const EMBEDDING_ORPHAN_GRACE_DAYS = 7

/** Queued/running runs older than this are assumed crashed and recovered as failed. */
export const STALE_RUN_TIMEOUT_MS = 2 * 60 * 60 * 1000

const DEFAULT_BATCH_SIZE = 500
const DEFAULT_RUN_BATCH_SIZE = 25
const DEFAULT_REVISION_CHUNK_SIZE = 100
const DEFAULT_KEEP_SUCCEEDED_RUNS = 2

export function pruneCutoff(days: number = PRUNE_RETENTION_DAYS, now: Date = new Date()): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000)
}

export type PruneResult = {
  runs: number
  revisions: number
  sections: number
  chunks: number
  bodies: number
}

export type OrphanPruneResult = {
  skipped: boolean
  revisions: number
  sections: number
  chunks: number
  bodies: number
  embeddings: number
}

export type PruneRunsOptions = {
  transientCutoff?: Date
  keepSucceededRuns?: number
  batchSize?: number
}

export type PruneOrphansOptions = {
  embeddingCutoff?: Date
  currentChunkerVersion?: number
  batchSize?: number
}

/** The slice of the database client that pruning needs; a transaction satisfies it too. */
type PruneClient = Pick<DB, 'select' | 'selectDistinct' | 'delete'>

export class SourceSyncError extends Error {
  override name = 'SourceSyncError'
}

export type SyncRun = typeof syncRun.$inferSelect

async function deleteInBatches<Row>(
  batchSize: number,
  selectBatch: (limit: number) => Promise<Row[]>,
  deleteBatch: (rows: Row[]) => Promise<unknown>,
): Promise<number> {
  let total = 0
  while (true) {
    const rows = await selectBatch(batchSize)
    if (rows.length === 0) break
    await deleteBatch(rows)
    total += rows.length
    if (rows.length < batchSize) break
  }
  return total
}

export class SyncRunRepo {
  private readonly ctx: SourceDatabase
  private readonly db: DB

  constructor(input: SourceDbInput) {
    this.ctx = asSourceDb(input)
    this.db = this.ctx.db
  }

  async createRun(datasourceIds: string[]): Promise<SyncRun> {
    const { sourceHeads, syncRun } = this.ctx.tables
    const [run] = await this.db.insert(syncRun).values({
      baseRunId: sql`(select ${sourceHeads.syncRunId} from ${sourceHeads} where ${sourceHeads.id} = ${SOURCE_HEAD_ID})`,
      datasourceIds,
      status: 'queued',
    }).returning()
    return run
  }

  async getRun(runId: number): Promise<SyncRun | null> {
    const { syncRun } = this.ctx.tables
    const [row] = await this.db.select().from(syncRun).where(eq(syncRun.id, runId)).limit(1)
    return row ?? null
  }

  async startRun(runId: number): Promise<void> {
    const { syncRun } = this.ctx.tables
    await this.db.update(syncRun).set({ status: 'running', startedAt: new Date() })
      .where(and(eq(syncRun.id, runId), eq(syncRun.status, 'queued')))
  }

  async getHead() {
    const { sourceHeads } = this.ctx.tables
    const [row] = await this.db.select().from(sourceHeads).where(eq(sourceHeads.id, SOURCE_HEAD_ID)).limit(1)
    return row ?? null
  }

  async hasActiveRuns(): Promise<boolean> {
    const { syncRun } = this.ctx.tables
    const [row] = await this.db.select({ id: syncRun.id }).from(syncRun)
      .where(inArray(syncRun.status, ['queued', 'running']))
      .limit(1)
    return row !== undefined
  }

  /**
   * Marks stalled queued/running runs as failed so their refs and snapshots
   * become eligible for pruning instead of blocking cleanup indefinitely.
   */
  async recoverStaleRuns(
    cutoff: Date = new Date(Date.now() - STALE_RUN_TIMEOUT_MS),
  ): Promise<number> {
    const { syncRun } = this.ctx.tables
    const recovered = await this.db.update(syncRun)
      .set({
        status: 'failed',
        finishedAt: new Date(),
        error: 'Run timed out and was marked failed by scheduled cleanup.',
      })
      .where(and(
        inArray(syncRun.status, ['queued', 'running']),
        lt(syncRun.createdAt, cutoff),
      ))
      .returning({ id: syncRun.id })
    return recovered.length
  }

  /**
   * Drops finished runs older than the retention cutoffs together with the refs,
   * datasource snapshots, and newly orphaned content rows (versions, sections,
   * chunks). Succeeded runs retain at least `keepSucceededRuns` newest runs and
   * the current head; heavy full-table sweeps (bodies, embeddings, crashed-run
   * revisions) are handled separately by `pruneOrphans`.
   */
  async pruneRunsBefore(cutoff: Date, options: PruneRunsOptions = {}): Promise<PruneResult> {
    const head = await this.getHead()
    const transientCutoff = options.transientCutoff ?? pruneCutoff(PRUNE_TRANSIENT_RETENTION_DAYS)
    const keepSucceededRuns = Math.max(1, options.keepSucceededRuns ?? DEFAULT_KEEP_SUCCEEDED_RUNS)
    const batchSize = Math.max(1, options.batchSize ?? DEFAULT_RUN_BATCH_SIZE)

    const protectedIds = await this.protectedRunIds(head?.syncRunId ?? null, keepSucceededRuns)
    const runIds = await this.expiredRunIds(cutoff, transientCutoff, protectedIds)
    if (runIds.length === 0) return { runs: 0, revisions: 0, sections: 0, chunks: 0, bodies: 0 }

    const totals: PruneResult = { runs: 0, revisions: 0, sections: 0, chunks: 0, bodies: 0 }
    for (const group of chunk(runIds, batchSize)) {
      const part = await this.db.transaction(async (tx) => this.pruneExpiredBatch(tx, group))
      totals.runs += part.runs
      totals.revisions += part.revisions
      totals.sections += part.sections
      totals.chunks += part.chunks
    }
    return totals
  }

  private async protectedRunIds(headRunId: number | null, keepSucceededRuns: number): Promise<number[]> {
    const { syncRun } = this.ctx.tables
    const recentSucceeded = await this.db.select({ id: syncRun.id }).from(syncRun)
      .where(eq(syncRun.status, 'succeeded'))
      .orderBy(desc(syncRun.id))
      .limit(keepSucceededRuns)

    const ids = new Set<number>(recentSucceeded.map((row) => row.id))
    if (headRunId != null) ids.add(headRunId)
    return [...ids]
  }

  private async expiredRunIds(
    succeededCutoff: Date,
    transientCutoff: Date,
    protectedIds: number[],
  ): Promise<number[]> {
    const { syncRun } = this.ctx.tables
    const protection = protectedIds.length > 0 ? notInArray(syncRun.id, protectedIds) : undefined

    const [oldSucceeded, oldTransient] = await Promise.all([
      this.db.select({ id: syncRun.id }).from(syncRun).where(and(
        eq(syncRun.status, 'succeeded'),
        lt(syncRun.finishedAt, succeededCutoff),
        protection,
      )),
      this.db.select({ id: syncRun.id }).from(syncRun).where(and(
        inArray(syncRun.status, ['unchanged', 'failed']),
        lt(syncRun.finishedAt, transientCutoff),
        protection,
      )),
    ])

    return [...new Set([...oldSucceeded, ...oldTransient].map((row) => row.id))]
  }

  private async pruneExpiredBatch(db: PruneClient, runIds: number[]): Promise<PruneResult> {
    const { syncRun, pageRef, datasource, pageRevision, pageSection, sectionChunk } = this.ctx.tables
    const candidates = await db.selectDistinct({ revisionId: pageRef.revisionId }).from(pageRef)
      .where(inArray(pageRef.syncRunId, runIds))

    await db.delete(pageRef).where(inArray(pageRef.syncRunId, runIds))
    await db.delete(datasource).where(inArray(datasource.syncRunId, runIds))
    await db.delete(syncRun).where(inArray(syncRun.id, runIds))

    let revisions = 0
    let sections = 0
    let chunks = 0
    for (const group of chunk(candidates.map((row) => row.revisionId), DEFAULT_REVISION_CHUNK_SIZE)) {
      // Re-check after the refs are gone: a revision still used by another run
      // must survive, only the rest is content nobody can reach.
      const aliveRows = await db.selectDistinct({ revisionId: pageRef.revisionId }).from(pageRef)
        .where(inArray(pageRef.revisionId, group))
      const alive = new Set(aliveRows.map((row) => row.revisionId))
      const orphans = group.filter((revisionId) => !alive.has(revisionId))
      if (orphans.length === 0) continue

      const deletedChunks = await db.delete(sectionChunk)
        .where(inArray(sectionChunk.revisionId, orphans))
        .returning({ id: sectionChunk.id })
      const deletedSections = await db.delete(pageSection)
        .where(inArray(pageSection.revisionId, orphans))
        .returning({ id: pageSection.id })
      await db.delete(pageRevision).where(inArray(pageRevision.revisionId, orphans))

      revisions += orphans.length
      sections += deletedSections.length
      chunks += deletedChunks.length
    }

    return { runs: runIds.length, revisions, sections, chunks, bodies: 0 }
  }

  /**
   * Sweeps global orphaned content rows in small batches, including revisions
   * left behind by mid-flight crashes before `page_ref` was written, outdated
   * chunker versions, orphaned `page_bodies`, and unreferenced `section_embeddings`
   * past the grace cutoff. Skips automatically while any sync run is active.
   */
  async pruneOrphans(options: PruneOrphansOptions = {}): Promise<OrphanPruneResult> {
    if (await this.hasActiveRuns()) {
      return { skipped: true, revisions: 0, sections: 0, chunks: 0, bodies: 0, embeddings: 0 }
    }

    const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE)
    const currentChunkerVersion = options.currentChunkerVersion ?? CHUNKER_VERSION
    const embeddingCutoff = options.embeddingCutoff ?? pruneCutoff(EMBEDDING_ORPHAN_GRACE_DAYS)
    const { pageRef, pageRevision, pageSection, sectionChunk, pageContent, sectionEmbedding } = this.ctx.tables

    const revisions = await deleteInBatches(
      batchSize,
      (limit) => this.db.select({ revisionId: pageRevision.revisionId }).from(pageRevision)
        .where(notExists(this.db.select({ present: sql`1` }).from(pageRef)
          .where(eq(pageRef.revisionId, pageRevision.revisionId))))
        .limit(limit),
      (rows) => this.db.delete(pageRevision)
        .where(inArray(pageRevision.revisionId, rows.map((row) => row.revisionId))),
    )

    const sections = await deleteInBatches(
      batchSize,
      (limit) => this.db.select({ id: pageSection.id }).from(pageSection)
        .where(notExists(this.db.select({ present: sql`1` }).from(pageRevision)
          .where(eq(pageRevision.revisionId, pageSection.revisionId))))
        .limit(limit),
      (rows) => this.db.delete(pageSection)
        .where(inArray(pageSection.id, rows.map((row) => row.id))),
    )

    const chunks = await deleteInBatches(
      batchSize,
      (limit) => this.db.select({ id: sectionChunk.id }).from(sectionChunk)
        .where(or(
          ne(sectionChunk.chunkerVersion, currentChunkerVersion),
          notExists(this.db.select({ present: sql`1` }).from(pageRevision)
            .where(eq(pageRevision.revisionId, sectionChunk.revisionId))),
        ))
        .limit(limit),
      (rows) => this.db.delete(sectionChunk)
        .where(inArray(sectionChunk.id, rows.map((row) => row.id))),
    )

    const bodies = await deleteInBatches(
      batchSize,
      (limit) => this.db.select({ hash: pageContent.hash }).from(pageContent)
        .where(notExists(this.db.select({ present: sql`1` }).from(pageRevision)
          .where(eq(pageRevision.contentHash, pageContent.hash))))
        .limit(limit),
      (rows) => this.db.delete(pageContent)
        .where(inArray(pageContent.hash, rows.map((row) => row.hash))),
    )

    // Keep composite-key predicates bounded per DELETE statement.
    const embeddingBatchSize = Math.min(batchSize, 100)
    const embeddings = await deleteInBatches(
      embeddingBatchSize,
      (limit) => this.db.select({
        contentHash: sectionEmbedding.contentHash,
        model: sectionEmbedding.model,
      }).from(sectionEmbedding)
        .where(and(
          lt(sectionEmbedding.createdAt, embeddingCutoff),
          notExists(this.db.select({ present: sql`1` }).from(sectionChunk)
            .where(eq(sectionChunk.contentHash, sectionEmbedding.contentHash))),
        ))
        .limit(limit),
      (rows) => this.db.delete(sectionEmbedding).where(or(
        ...rows.map((row) => and(
          eq(sectionEmbedding.contentHash, row.contentHash),
          eq(sectionEmbedding.model, row.model),
        )),
      )),
    )

    return { skipped: false, revisions, sections, chunks, bodies, embeddings }
  }

  /**
   * Commits a run once its content is synced. This is the point where the head
   * advances and the content becomes publicly readable; the search index catches
   * up afterwards.
   */
  async publishRun(runId: number) {
    const { sourceHeads, syncRun } = this.ctx.tables
    const now = new Date()
    await this.db.insert(sourceHeads).values({
      id: SOURCE_HEAD_ID,
      syncRunId: runId,
      publishedAt: now,
    })
      .onConflictDoUpdate({
        target: sourceHeads.id,
        set: { syncRunId: runId, publishedAt: now },
      })
    await this.db.update(syncRun).set({ status: 'succeeded', finishedAt: now, error: null })
      .where(and(eq(syncRun.id, runId), eq(syncRun.status, 'running')))
  }

  /**
   * Records a run that found nothing to publish. It writes no refs and never
   * moves the head, so readers keep the previous run untouched.
   */
  async completeUnchangedRun(runId: number): Promise<void> {
    const { syncRun } = this.ctx.tables
    await this.db.update(syncRun).set({ status: 'unchanged', finishedAt: new Date(), error: null })
      .where(and(eq(syncRun.id, runId), eq(syncRun.status, 'running')))
  }

  async failRun(runId: number, error: unknown): Promise<void> {
    const { syncRun } = this.ctx.tables
    const message = error instanceof Error ? error.message : String(error)
    await this.db.update(syncRun).set({ status: 'failed', finishedAt: new Date(), error: message })
      .where(and(eq(syncRun.id, runId), inArray(syncRun.status, ['queued', 'running'])))
  }
}
