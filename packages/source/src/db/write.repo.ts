import { and, eq, inArray, ne } from 'drizzle-orm'
import { asSourceDb, type SourceDatabase, type SourceDbInput } from './index'
import type { DB } from './schema'
import type { pageContent, pageRef, pageRevision } from './schema/content'
import type { datasource as syncDatasource } from './schema/sync'
import { chunk, chunkD1Columns } from '../utils/chunk'

export const SOURCE_HEAD_ID = 'current'

export class SourceSyncError extends Error {
  override name = 'SourceSyncError'
}

export type DatasourceSnapshot = {
  datasource: Omit<typeof syncDatasource.$inferInsert, 'id' | 'snapshotHash' | 'createdAt'>
  /** Content hash of metadata, tree and refs; see `snapshotHash`. */
  hash: string
  bodies: (typeof pageContent.$inferInsert)[]
  revisions: (typeof pageRevision.$inferInsert)[]
  refs: Pick<typeof pageRef.$inferInsert, 'revisionId' | 'url' | 'publishedAt'>[]
}

export class SourceWriteRepo {
  private readonly ctx: SourceDatabase
  private readonly db: DB

  constructor(input: SourceDbInput) {
    this.ctx = asSourceDb(input)
    this.db = this.ctx.db
  }

  /**
   * True when the base run links a datasource with the same content hash.
   * The hash covers metadata, tree and every (url, revision) pair, so one
   * string comparison replaces reading and diffing all refs.
   */
  async datasourceUnchanged(baseRunId: number, snapshot: DatasourceSnapshot): Promise<boolean> {
    const { datasource, runDatasource } = this.ctx.tables
    const [existing] = await this.db.select({ snapshotHash: datasource.snapshotHash })
      .from(runDatasource)
      .innerJoin(datasource, eq(datasource.id, runDatasource.datasourceId))
      .where(and(eq(runDatasource.syncRunId, baseRunId), eq(datasource.slug, snapshot.datasource.slug)))
      .limit(1)
    return existing?.snapshotHash != null && existing.snapshotHash === snapshot.hash
  }

  /**
   * Links a datasource snapshot already published by the base run into a new
   * run. Used when another datasource changed: the run still needs a complete
   * manifest, and one link row is the whole cost.
   */
  async linkDatasourceFromRun(baseRunId: number, runId: number, slug: string, sortOrder: number): Promise<void> {
    const { datasource, runDatasource } = this.ctx.tables
    const [source] = await this.db.select({ datasourceId: runDatasource.datasourceId })
      .from(runDatasource)
      .innerJoin(datasource, eq(datasource.id, runDatasource.datasourceId))
      .where(and(eq(runDatasource.syncRunId, baseRunId), eq(datasource.slug, slug)))
      .limit(1)
    if (!source) throw new SourceSyncError(`Datasource "${slug}" is missing from run ${baseRunId}.`)
    await this.db.insert(runDatasource)
      .values({ syncRunId: runId, datasourceId: source.datasourceId, sortOrder })
      .onConflictDoNothing()
  }

  async writeDatasource(runId: number, snapshot: DatasourceSnapshot, sortOrder: number): Promise<{ datasourceId: number; pages: number }> {
    const { datasource, pageContent, pageRef, pageRevision, runDatasource } = this.ctx.tables
    const { bodies, revisions, refs, datasource: ds, hash } = snapshot
    const bodyGroups = this.ctx.backend === 'd1' ? chunkD1Columns(bodies, 2) : chunk(bodies, 200)
    for (const group of bodyGroups) {
      await this.db.insert(pageContent).values(group).onConflictDoNothing()
    }

    const revisionGroups = this.ctx.backend === 'd1' ? chunkD1Columns(revisions, 13) : chunk(revisions, 500)
    for (const group of revisionGroups) {
      await this.db.insert(pageRevision).values(group).onConflictDoNothing()
    }

    const [inserted] = await this.db.insert(datasource).values({ ...ds, snapshotHash: hash })
      .onConflictDoNothing()
      .returning({ id: datasource.id })
    const datasourceId = inserted?.id ?? await this.findDatasourceId(ds.slug, hash)

    // An earlier attempt can leave a snapshot row without all of its refs when
    // the step failed mid-write. Upserting heals it; never assume a reused
    // snapshot is complete just because its row exists.
    if (refs.length > 0) {
      const rows = refs.map((ref) => ({ ...ref, datasourceId }))
      if (this.ctx.backend === 'd1') {
        const statements = chunkD1Columns(rows, 4).map((group) => this.db.insert(pageRef).values(group).onConflictDoNothing())
        // @ts-ignore drizzle D1 batch expects a non-empty tuple
        await this.db.batch(statements)
      } else {
        await this.db.transaction(async (tx) => {
          for (const group of chunk(rows, 1000)) {
            await tx.insert(pageRef).values(group).onConflictDoNothing()
          }
        })
      }
    }

    // A retried step can leave a link to an older snapshot of the same slug.
    await this.replaceRunDatasource(runId, datasourceId, ds.slug)
    await this.db.insert(runDatasource)
      .values({ syncRunId: runId, datasourceId, sortOrder })
      .onConflictDoNothing()

    return { datasourceId, pages: refs.length }
  }

  private async findDatasourceId(slug: string, hash: string): Promise<number> {
    const { datasource } = this.ctx.tables
    const [row] = await this.db.select({ id: datasource.id }).from(datasource)
      .where(and(eq(datasource.slug, slug), eq(datasource.snapshotHash, hash)))
      .limit(1)
    if (!row) throw new SourceSyncError(`Datasource "${slug}" could not be persisted.`)
    return row.id
  }

  private async replaceRunDatasource(runId: number, datasourceId: number, slug: string): Promise<void> {
    const { datasource, runDatasource } = this.ctx.tables
    const stale = await this.db.select({ datasourceId: runDatasource.datasourceId })
      .from(runDatasource)
      .innerJoin(datasource, eq(datasource.id, runDatasource.datasourceId))
      .where(and(
        eq(runDatasource.syncRunId, runId),
        eq(datasource.slug, slug),
        ne(runDatasource.datasourceId, datasourceId),
      ))
    if (stale.length === 0) return
    await this.db.delete(runDatasource).where(and(
      eq(runDatasource.syncRunId, runId),
      inArray(runDatasource.datasourceId, stale.map((row) => row.datasourceId)),
    ))
  }
}
