import { sql } from 'drizzle-orm'
import { asSourceDb, type SourceDatabase, type SourceDbInput } from './index'
import type { DB } from './schema'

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

export class SearchReadRepo {
  private readonly ctx: SourceDatabase
  private readonly db: DB

  constructor(input: SourceDbInput) {
    this.ctx = asSourceDb(input)
    this.db = this.ctx.db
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
    const match = fuzzy
      ? sql`ARRAY[s.page_title, s.heading_title, s.content] &@* ${query}`
      : sql`ARRAY[s.page_title, s.heading_title, s.content] &@ pgroonga_condition(${query}, weights => '{10,4,1}')`
    const rows = await this.db.execute(sql`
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
        on r.revision_id = s.revision_id and r.sync_run_id = ${syncRunId}
      join mdark.datasources d
        on d.id = r.datasource_id and d.sync_run_id = r.sync_run_id
      where ${match}
        and (${tag ?? null}::text is null or d.slug = ${tag ?? null})
      order by pgroonga_score(s.tableoid, s.ctid) desc, r.published_at desc
      limit ${limit}
    `)
    return rows as unknown as SearchSectionHit[]
  }
}
