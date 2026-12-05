import { and, eq, inArray, notExists, sql } from 'drizzle-orm'
import { asSourceDb, type SourceDbInput } from '../db'
import { pageContent, pageRef, pageRevision, pageSection } from '../db/schema/pg/content'
import { sectionChunk } from '../db/schema/pg/vector'
import { chunkSections, CHUNKER_VERSION } from '../sync/chunks'
import { parsePageSections } from '../sync/sections'
import { chunk } from '../utils/chunk'
import { hash } from '../utils/hash'

const REVISIONS_PER_BATCH = 200
const SECTIONS_PER_INSERT = 500
const CHUNKS_PER_INSERT = 500

export type SectionIndexResult = { revisions: number; sections: number }

/**
 * Fills page_sections for revisions of a run that have none yet.
 * Sections derive from immutable revision content and PGroonga indexes rows
 * inline, so a revision parsed by any earlier run needs no work.
 */
export async function indexRunSections(input: SourceDbInput, runId: number): Promise<SectionIndexResult> {
  const ctx = asSourceDb(input)
  const db = ctx.db

  // One row per revision in the run that has no sections. The page title is
  // denormalized because PGroonga weights it in the same row.
  const pending = await db.select({
    revisionId: pageRevision.revisionId,
    pageTitle: pageRevision.title,
    markdown: pageContent.markdown,
  }).from(pageRef)
    .innerJoin(pageRevision, eq(pageRevision.revisionId, pageRef.revisionId))
    .innerJoin(pageContent, eq(pageContent.hash, pageRevision.contentHash))
    .where(and(
      eq(pageRef.syncRunId, runId),
      notExists(db.select({ present: sql`1` }).from(pageSection)
        .where(eq(pageSection.revisionId, pageRef.revisionId))),
    ))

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

export type ChunkIndexResult = { revisions: number; chunks: number }

/**
 * Fills section_chunks for revisions of a run that have none at the current
 * CHUNKER_VERSION. A revision is chunked as a whole: its rows are replaced, so
 * sections and their chunk ordinals always come from the same run of the
 * chunker. Text hashes let embeddings survive a rewrite.
 *
 * A revision whose sections all fall below the minimum yields no rows and is
 * retried on every run; such revisions are rare and each retry is one query.
 */
export async function chunkRunSections(input: SourceDbInput, runId: number): Promise<ChunkIndexResult> {
  const ctx = asSourceDb(input)
  const db = ctx.db

  const pending = await db.select({ revisionId: pageRef.revisionId }).from(pageRef)
    .where(and(
      eq(pageRef.syncRunId, runId),
      notExists(db.select({ present: sql`1` }).from(sectionChunk).where(and(
        eq(sectionChunk.revisionId, pageRef.revisionId),
        eq(sectionChunk.chunkerVersion, CHUNKER_VERSION),
      ))),
    ))
  const revisionIds = [...new Set(pending.map((item) => item.revisionId))]

  let chunkCount = 0
  for (const group of chunk(revisionIds, REVISIONS_PER_BATCH)) {
    const sections = await db.select({
      revisionId: pageSection.revisionId,
      ordinal: pageSection.ordinal,
      content: pageSection.content,
    }).from(pageSection).where(inArray(pageSection.revisionId, group))

    const byRevision = new Map<string, typeof sections>()
    for (const section of sections) {
      const list = byRevision.get(section.revisionId)
      if (list) list.push(section)
      else byRevision.set(section.revisionId, [section])
    }

    const rows = await Promise.all(group.flatMap((revisionId) =>
      chunkSections(byRevision.get(revisionId) ?? [])
        .map(async (planned) => ({
          revisionId,
          sectionOrdinal: planned.sectionOrdinal,
          chunkOrdinal: planned.chunkOrdinal,
          chunkerVersion: CHUNKER_VERSION,
          content: planned.content,
          contentHash: await hash(planned.content),
        }))))

    // A crashed attempt can leave a revision half-written; deleting first keeps
    // the rows consistent with the unique (revision, section, chunk).
    await db.transaction(async (tx) => {
      await tx.delete(sectionChunk).where(inArray(sectionChunk.revisionId, group))
      for (const batch of chunk(rows, CHUNKS_PER_INSERT)) {
        await tx.insert(sectionChunk).values(batch).onConflictDoNothing()
      }
    })
    chunkCount += rows.length
  }
  return { revisions: revisionIds.length, chunks: chunkCount }
}

