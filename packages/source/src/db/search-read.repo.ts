import { and, eq, inArray, sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { asSourceDb, type SourceDatabase, type SourceDbInput } from './index'
import type { DB } from './schema'
import { chunk, chunkD1Columns } from '../utils/chunk'

export interface PublishedSearch {
  syncRunId: number | null
  slot: string | null
}

export interface SearchSectionHit {
  id: number
  revisionId: string
  headingId: string | null
  headingTitle: string | null
  pageTitle: string
  url: string
  tag: string
  content: string
  score: number
  publishedAt: Date
}

export interface SearchSectionResult {
  id: number
  revisionId: string
  headingId: string | null
  headingTitle: string | null
  content: string
  ordinal: number
  pageTitle: string
  url: string
}

export class SearchReadRepo {
  private readonly ctx: SourceDatabase
  private readonly db: DB

  constructor(input: SourceDbInput) {
    this.ctx = asSourceDb(input)
    this.db = this.ctx.db
  }

  async getPublishedSearch(): Promise<PublishedSearch | null> {
    const { sourceHeads } = this.ctx.tables
    const [head] = await this.db.select({ syncRunId: sourceHeads.syncRunId, slot: sourceHeads.searchSlot })
      .from(sourceHeads).where(eq(sourceHeads.id, 'current')).limit(1)
    if (!head?.slot) return null
    return { syncRunId: head.syncRunId, slot: head.slot }
  }

  async resolveSections(syncRunId: number, ids: number[]): Promise<SearchSectionResult[]> {
    if (ids.length === 0) return []
    const { pageRef, pageRevision, pageSection, runDatasource } = this.ctx.tables
    const rows: SearchSectionResult[] = await this.db.select({
      id: pageSection.id,
      revisionId: pageSection.revisionId,
      headingId: pageSection.headingId,
      headingTitle: pageSection.headingTitle,
      content: pageSection.content,
      ordinal: pageSection.ordinal,
      pageTitle: pageRevision.title,
      url: pageRef.url,
    }).from(pageSection)
      .innerJoin(pageRevision, eq(pageRevision.revisionId, pageSection.revisionId))
      .innerJoin(pageRef, eq(pageRef.revisionId, pageSection.revisionId))
      .innerJoin(runDatasource, and(
        eq(runDatasource.datasourceId, pageRef.datasourceId),
        eq(runDatasource.syncRunId, syncRunId),
      ))
      .where(inArray(pageSection.id, ids))
    return rows
  }

  async listSearchSectionKeys(runId: number) {
    const { pageRef, pageSection, runDatasource } = this.ctx.tables
    return this.db.select({ sectionId: pageSection.id, revisionId: pageSection.revisionId })
      .from(pageRef)
      .innerJoin(runDatasource, and(
        eq(runDatasource.datasourceId, pageRef.datasourceId),
        eq(runDatasource.syncRunId, runId),
      ))
      .innerJoin(pageSection, eq(pageSection.revisionId, pageRef.revisionId))
  }

  async listSearchFiles(runId: number) {
    const { pageRef, runDatasource } = this.ctx.tables
    return this.db.select({ revisionId: pageRef.revisionId })
      .from(pageRef)
      .innerJoin(runDatasource, and(
        eq(runDatasource.datasourceId, pageRef.datasourceId),
        eq(runDatasource.syncRunId, runId),
      ))
  }

  async getSearchFiles(runId: number, fileHashes: string[]) {
    const { datasource, pageContent, pageRef, pageRevision, runDatasource } = this.ctx.tables
    const unique = [...new Set(fileHashes)]
    const groups = this.ctx.backend === 'd1' ? chunkD1Columns(unique, 1) : chunk(unique, 500)
    const rows = await Promise.all(groups.map((group) => {
      return this.db.select({
        revisionId: pageRevision.revisionId,
        headingId: pageRevision.title,
        headingTitle: pageRevision.title,
        content: pageContent.markdown,
        pageTitle: pageRevision.title,
        description: pageRevision.description,
        url: pageRef.url,
        tag: datasource.slug,
      }).from(pageRef)
        .innerJoin(pageRevision, eq(pageRevision.revisionId, pageRef.revisionId))
        .innerJoin(pageContent, eq(pageContent.hash, pageRevision.contentHash))
        .innerJoin(runDatasource, and(
          eq(runDatasource.datasourceId, pageRef.datasourceId),
          eq(runDatasource.syncRunId, runId),
        ))
        .innerJoin(datasource, eq(datasource.id, pageRef.datasourceId))
        .where(inArray(pageRevision.revisionId, group))
    }))
    return rows.flat()
  }

  async getSearchSections(runId: number, sectionIds: number[]) {
    const { datasource, pageRef, pageRevision, pageSection, runDatasource } = this.ctx.tables
    return this.db.select({
      id: pageSection.id,
      revisionId: pageSection.revisionId,
      headingId: pageSection.headingId,
      headingTitle: pageSection.headingTitle,
      content: pageSection.content,
      ordinal: pageSection.ordinal,
      pageTitle: pageRevision.title,
      url: pageRef.url,
      tag: datasource.slug,
    }).from(pageRef)
      .innerJoin(pageRevision, eq(pageRevision.revisionId, pageRef.revisionId))
      .innerJoin(pageSection, eq(pageSection.revisionId, pageRef.revisionId))
      .innerJoin(runDatasource, and(
        eq(runDatasource.datasourceId, pageRef.datasourceId),
        eq(runDatasource.syncRunId, runId),
      ))
      .innerJoin(datasource, eq(datasource.id, pageRef.datasourceId))
      .where(inArray(pageSection.id, sectionIds))
  }

  /**
   * PGroonga full-text search over the published head run. Sections are
   * resolved against page_ref at query time, so only content visible in that
   * run can match. A fuzzy pass runs only when the exact pass finds nothing.
   */
  async searchSections(
    syncRunId: number,
    query: string,
    options: { tag?: string; limit?: number } = {},
  ): Promise<SearchSectionHit[]> {
    if (this.ctx.backend !== 'pg') return []
    const limit = options.limit ?? 20
    const exact = await this.querySections(syncRunId, query, options.tag, limit, false)
    if (exact.length > 0) return exact
    try {
      return await this.querySections(syncRunId, query, options.tag, limit, true)
    } catch {
      // Similar search requires an index scan; fall back to no results.
      return []
    }
  }

  private async querySections(
    syncRunId: number,
    query: string,
    tag: string | undefined,
    limit: number,
    fuzzy: boolean,
  ): Promise<SearchSectionHit[]> {
    const pg = this.db as unknown as PostgresJsDatabase
    const match = fuzzy
      ? sql`ARRAY[s.page_title, s.heading_title, s.content] &@* ${query}`
      : sql`ARRAY[s.page_title, s.heading_title, s.content] &@ pgroonga_condition(${query}, weights => '{10,4,1}')`
    const rows = await pg.execute(sql`
      select s.id,
             s.revision_id as "revisionId",
             s.heading_id as "headingId",
             s.heading_title as "headingTitle",
             s.page_title as "pageTitle",
             r.url,
             d.slug as "tag",
             coalesce(nullif(array_to_string((pgroonga_snippet_html(s.content,
               pgroonga_query_extract_keywords(${query}), 300))[1:2], ' … '), ''),
               pgroonga_highlight_html(left(s.content, 300),
                 pgroonga_query_extract_keywords(${query}))) as "content",
             pgroonga_score(s.tableoid, s.ctid) as "score",
             r.published_at as "publishedAt"
      from mdark.page_sections s
      join mdark.page_ref r
        on r.revision_id = s.revision_id
      join mdark.run_datasources rd
        on rd.datasource_id = r.datasource_id and rd.sync_run_id = ${syncRunId}
      join mdark.datasources d
        on d.id = r.datasource_id
      where ${match}
        and (${tag ?? null}::text is null or d.slug = ${tag ?? null})
      order by pgroonga_score(s.tableoid, s.ctid) desc, r.published_at desc
      limit ${limit}
    `)
    return rows as unknown as SearchSectionHit[]
  }
}
