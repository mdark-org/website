import { and, eq, inArray, lt, ne, notExists, sql } from 'drizzle-orm'
import { asSourceDb, type SourceDatabase, type SourceDbInput } from './index'
import { chunk } from '../utils/chunk'
import type { DB, syncRun } from './schema'

export const SOURCE_HEAD_ID = 'current'

/** Runs older than this are pruned together with their refs and orphaned content. */
export const PRUNE_RETENTION_DAYS = 7

export function pruneCutoff(days: number = PRUNE_RETENTION_DAYS): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000)
}

export type PruneResult = {
  runs: number
  revisions: number
  sections: number
  bodies: number
}

/** The slice of the database client that pruning needs; a transaction satisfies it too. */
type PruneClient = Pick<DB, 'select' | 'selectDistinct' | 'delete'>

export class SourceSyncError extends Error {
  override name = 'SourceSyncError'
}

export type SyncRun = typeof syncRun.$inferSelect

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

  /**
   * Drops finished runs older than the cutoff together with their links and
   * the snapshots no surviving run links any more. Content rows (versions,
   * bodies, sections) are shared between snapshots, so only those no remaining
   * ref uses are deleted. The head run and unfinished runs are never pruned.
   */
  async pruneRunsBefore(cutoff: Date): Promise<PruneResult> {
    const head = await this.getHead()
    const runIds = await this.expiredRunIds(cutoff, head?.syncRunId ?? null)
    if (runIds.length === 0) return { runs: 0, revisions: 0, sections: 0, bodies: 0 }
    if (this.ctx.backend === 'd1') {
      return await this.pruneExpired(this.db, runIds, cutoff)
    }
    return await this.db.transaction(async (tx) => this.pruneExpired(tx, runIds, cutoff))
  }

  private async expiredRunIds(cutoff: Date, headRunId: number | null): Promise<number[]> {
    const { syncRun } = this.ctx.tables
    const rows = await this.db.select({ id: syncRun.id }).from(syncRun)
      .where(and(
        lt(syncRun.finishedAt, cutoff),
        inArray(syncRun.status, ['succeeded', 'unchanged', 'failed']),
        headRunId != null ? ne(syncRun.id, headRunId) : undefined,
      ))
    return rows.map((row) => row.id)
  }

  private async pruneExpired(db: PruneClient, runIds: number[], cutoff: Date): Promise<PruneResult> {
    const { syncRun, runDatasource, pageRef, datasource, pageRevision, pageContent, pageSection } = this.ctx.tables

    // Snapshots published by the expired runs, plus snapshots that never got a
    // link because an earlier attempt failed mid-write.
    const linked = await db.selectDistinct({ datasourceId: runDatasource.datasourceId }).from(runDatasource)
      .where(inArray(runDatasource.syncRunId, runIds))
    const linkedIds = linked.map((row) => row.datasourceId)
    const unlinked = await db.select({ id: datasource.id }).from(datasource)
      .where(and(
        lt(datasource.createdAt, cutoff),
        notExists(db.select({ present: sql`1` }).from(runDatasource)
          .where(eq(runDatasource.datasourceId, datasource.id))),
      ))
    const unlinkedIds = unlinked.map((row) => row.id)

    const scopeIds = [...new Set([...linkedIds, ...unlinkedIds])]
    const candidates = scopeIds.length === 0 ? [] : await db.selectDistinct({ revisionId: pageRef.revisionId }).from(pageRef)
      .where(inArray(pageRef.datasourceId, scopeIds))

    await db.delete(runDatasource).where(inArray(runDatasource.syncRunId, runIds))

    // A snapshot still linked by another surviving run must keep its refs.
    const alive = linkedIds.length === 0 ? [] : await db.selectDistinct({ datasourceId: runDatasource.datasourceId }).from(runDatasource)
      .where(inArray(runDatasource.datasourceId, linkedIds))
    const aliveSet = new Set(alive.map((row) => row.datasourceId))
    const orphanIds = [...linkedIds.filter((id) => !aliveSet.has(id)), ...unlinkedIds]
    for (const group of chunk(orphanIds, 500)) {
      // Delete the row first and only strip refs of snapshots that really went,
      // so a concurrent link can never lose its pages.
      const deleted = await db.delete(datasource).where(inArray(datasource.id, group))
        .returning({ id: datasource.id })
      const deletedIds = deleted.map((row) => row.id)
      if (deletedIds.length > 0) {
        await db.delete(pageRef).where(inArray(pageRef.datasourceId, deletedIds))
      }
    }
    await db.delete(syncRun).where(inArray(syncRun.id, runIds))

    let revisions = 0
    let sections = 0
    for (const group of chunk(candidates.map((row) => row.revisionId), 1000)) {
      // Re-check after the refs are gone: a revision still used by another run
      // must survive, only the rest is content nobody can reach.
      const aliveRows = await db.selectDistinct({ revisionId: pageRef.revisionId }).from(pageRef)
        .where(inArray(pageRef.revisionId, group))
      const alive = new Set(aliveRows.map((row) => row.revisionId))
      const orphans = group.filter((revisionId) => !alive.has(revisionId))
      if (orphans.length === 0) continue

      const deletedSections = await db.delete(pageSection)
        .where(inArray(pageSection.revisionId, orphans))
        .returning({ id: pageSection.id })
      await db.delete(pageRevision).where(inArray(pageRevision.revisionId, orphans))
      revisions += orphans.length
      sections += deletedSections.length
    }

    const deletedBodies = await db.delete(pageContent)
      .where(notExists(db.select({ present: sql`1` }).from(pageRevision)
        .where(eq(pageRevision.contentHash, pageContent.hash))))
      .returning({ hash: pageContent.hash })

    return { runs: runIds.length, revisions, sections, bodies: deletedBodies.length }
  }

  /**
   * The index a run must write. Indexing no longer alternates between A/B slots:
   * every run applies its diff to the published index, so the name never rotates.
   */
  async getIndexSlot(fallbackSlot: string): Promise<string> {
    const head = await this.getHead()
    return head?.searchSlot ?? fallbackSlot
  }

  /**
   * Commits a run once its content is synced. This is the point where the head
   * advances and the content becomes publicly readable; the search index catches
   * up afterwards.
   */
  async publishRun(runId: number, slot: string) {
    const { sourceHeads, syncRun } = this.ctx.tables
    const now = new Date()
    await this.db.insert(sourceHeads).values({
      id: SOURCE_HEAD_ID,
      syncRunId: runId,
      searchSlot: slot,
      publishedAt: now,
    })
      .onConflictDoUpdate({
        target: sourceHeads.id,
        set: { syncRunId: runId, searchSlot: slot, publishedAt: now },
      })
    await this.db.update(syncRun).set({ status: 'succeeded', finishedAt: now, error: null })
      .where(and(eq(syncRun.id, runId), eq(syncRun.status, 'running')))
  }

  /**
   * Marks a run as finished without publishing it. The run has no links and no
   * refs, so pruning skips all cascades for it.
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
