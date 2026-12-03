import { and, eq, inArray, notExists, sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { asSourceDb, type SourceDbInput } from '../db'
import { pageContent, pageRef, pageRevision, pageSection } from '../db/schema/pg/content'
import { runDatasource } from '../db/schema/pg/sync'
import { parsePageSections } from '../sync/sections'
import { chunk } from '../utils/chunk'

const REVISIONS_PER_BATCH = 200
const SECTIONS_PER_INSERT = 500

export type SectionIndexResult = { revisions: number; sections: number }

/**
 * Fills page_sections for revisions of a run that have none yet.
 * Sections derive from immutable revision content and PGroonga indexes rows
 * inline, so a revision parsed by any earlier run needs no work.
 */
export async function indexRunSections(input: SourceDbInput, runId: number): Promise<SectionIndexResult> {
  const ctx = asSourceDb(input)
  if (ctx.backend !== 'pg') return { revisions: 0, sections: 0 }
  const db = ctx.db as unknown as PostgresJsDatabase

  // One row per revision in the run that has no sections. The page title is
  // denormalized because PGroonga weights it in the same row.
  const pending = await db.select({
    revisionId: pageRevision.revisionId,
    pageTitle: pageRevision.title,
    markdown: pageContent.markdown,
  }).from(pageRef)
    .innerJoin(runDatasource, and(
      eq(runDatasource.datasourceId, pageRef.datasourceId),
      eq(runDatasource.syncRunId, runId),
    ))
    .innerJoin(pageRevision, eq(pageRevision.revisionId, pageRef.revisionId))
    .innerJoin(pageContent, eq(pageContent.hash, pageRevision.contentHash))
    .where(notExists(db.select({ present: sql`1` }).from(pageSection)
      .where(eq(pageSection.revisionId, pageRef.revisionId))))

  const revisions = new Map(pending.map((item) => [item.revisionId, item]))
  let sections = 0
  for (const group of chunk([...revisions.values()], REVISIONS_PER_BATCH)) {
    const rows = group.flatMap(({ revisionId, pageTitle, markdown }) =>
      parsePageSections({ revisionId, markdown }).map((section) => ({ ...section, pageTitle })))
    // A crashed attempt can leave a revision half-written; rewriting the whole
    // group keeps sections consistent with their unique (revision, ordinal).
    await db.transaction(async (tx) => {
      await tx.delete(pageSection).where(inArray(pageSection.revisionId, group.map((item) => item.revisionId)))
      for (const batch of chunk(rows, SECTIONS_PER_INSERT)) {
        await tx.insert(pageSection).values(batch).onConflictDoNothing()
      }
    })
    sections += rows.length
  }
  return { revisions: revisions.size, sections }
}
