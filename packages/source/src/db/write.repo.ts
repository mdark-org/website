import { and, eq } from 'drizzle-orm'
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
  datasource: Omit<typeof syncDatasource.$inferInsert, 'id' | 'syncRunId'>
  bodies: (typeof pageContent.$inferInsert)[]
  revisions: (typeof pageRevision.$inferInsert)[]
  refs: Pick<typeof pageRef.$inferInsert, 'revisionId' | 'url' | 'publishedAt'>[]
}

/**
 * JSON with sorted keys. Trees come from the builder in one order and from
 * jsonb in another, so plain JSON.stringify cannot compare them.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const record = value as Record<string, unknown>
  const entries = Object.keys(record).sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
  return `{${entries.join(',')}}`
}

export class SourceWriteRepo {
  private readonly ctx: SourceDatabase
  private readonly db: DB

  constructor(input: SourceDbInput) {
    this.ctx = asSourceDb(input)
    this.db = this.ctx.db
  }

  /**
   * True when the base run holds an identical datasource row. Trees are
   * compared canonically and refs by (url, revision); revision ids already
   * cover the page content.
   */
  async datasourceUnchanged(baseRunId: number, snapshot: DatasourceSnapshot): Promise<boolean> {
    const { datasource, pageRef } = this.ctx.tables
    const [base] = await this.db.select().from(datasource)
      .where(and(eq(datasource.syncRunId, baseRunId), eq(datasource.slug, snapshot.datasource.slug)))
      .limit(1)
    if (!base) return false

    const ds = snapshot.datasource
    if (base.name !== ds.name
      || base.description !== ds.description
      || (base.icon ?? null) !== (ds.icon ?? null)
      || base.mountedPath !== ds.mountedPath
      || base.sortOrder !== ds.sortOrder
      || canonicalJson(base.tree) !== canonicalJson(ds.tree)) {
      return false
    }

    const baseRefs = await this.db.select({ url: pageRef.url, revisionId: pageRef.revisionId })
      .from(pageRef)
      .where(eq(pageRef.datasourceId, base.id))
    if (baseRefs.length !== snapshot.refs.length) return false
    const revisions = new Map(baseRefs.map((ref) => [ref.url, ref.revisionId]))
    return snapshot.refs.every((ref) => revisions.get(ref.url) === ref.revisionId)
  }

  /**
   * Copies a datasource the base run already holds into a new run. A published
   * run needs a complete datasource set, and an unchanged datasource is copied
   * row for row instead of being rebuilt and rewritten.
   */
  async copyDatasourceFromRun(baseRunId: number, runId: number, slug: string, sortOrder: number): Promise<void> {
    const { datasource, pageRef } = this.ctx.tables
    const [base] = await this.db.select().from(datasource)
      .where(and(eq(datasource.syncRunId, baseRunId), eq(datasource.slug, slug)))
      .limit(1)
    if (!base) throw new SourceSyncError(`Datasource "${slug}" is missing from run ${baseRunId}.`)

    const [inserted] = await this.db.insert(datasource).values({
      slug: base.slug,
      name: base.name,
      description: base.description,
      icon: base.icon,
      mountedPath: base.mountedPath,
      sortOrder,
      tree: base.tree,
      syncRunId: runId,
    }).onConflictDoNothing().returning({ id: datasource.id })
    const datasourceId = inserted?.id ?? await this.findDatasourceId(runId, slug)

    const refs = await this.db.select({
      revisionId: pageRef.revisionId,
      url: pageRef.url,
      publishedAt: pageRef.publishedAt,
    }).from(pageRef).where(eq(pageRef.datasourceId, base.id))
    await this.insertRefs(runId, datasourceId, refs)
  }

  async writeDatasource(runId: number, snapshot: DatasourceSnapshot): Promise<{ datasourceId: number; pages: number }> {
    const { datasource, pageContent, pageRef, pageRevision } = this.ctx.tables
    const { bodies, revisions, refs, datasource: ds } = snapshot
    const bodyGroups = this.ctx.backend === 'd1' ? chunkD1Columns(bodies, 2) : chunk(bodies, 200)
    for (const group of bodyGroups) {
      await this.db.insert(pageContent).values(group).onConflictDoNothing()
    }

    const revisionGroups = this.ctx.backend === 'd1' ? chunkD1Columns(revisions, 13) : chunk(revisions, 500)
    for (const group of revisionGroups) {
      await this.db.insert(pageRevision).values(group).onConflictDoNothing()
    }

    const [inserted] = await this.db.insert(datasource).values({ ...ds, syncRunId: runId })
      .onConflictDoNothing()
      .returning({ id: datasource.id })
    // A retried step can find the row it wrote before it failed.
    const datasourceId = inserted?.id ?? await this.findDatasourceId(runId, ds.slug)
    await this.insertRefs(runId, datasourceId, refs)

    return { datasourceId, pages: refs.length }
  }

  private async insertRefs(
    runId: number,
    datasourceId: number,
    refs: Pick<typeof pageRef.$inferInsert, 'revisionId' | 'url' | 'publishedAt'>[],
  ): Promise<void> {
    const { pageRef } = this.ctx.tables
    if (refs.length === 0) return
    const rows = refs.map((ref) => ({ ...ref, syncRunId: runId, datasourceId }))
    if (this.ctx.backend === 'd1') {
      const statements = chunkD1Columns(rows, 6).map((group) =>
        this.db.insert(pageRef).values(group).onConflictDoNothing(),
      )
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

  private async findDatasourceId(runId: number, slug: string): Promise<number> {
    const { datasource } = this.ctx.tables
    const [row] = await this.db.select({ id: datasource.id }).from(datasource)
      .where(and(eq(datasource.syncRunId, runId), eq(datasource.slug, slug)))
      .limit(1)
    if (!row) throw new SourceSyncError(`Datasource "${slug}" could not be persisted.`)
    return row.id
  }
}
