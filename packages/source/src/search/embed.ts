import { and, eq, notExists, sql } from 'drizzle-orm'
import { asSourceDb, type SourceDbInput } from '../db'
import { pageRef } from '../db/schema/pg/content'
import { EMBEDDING_DIMENSIONS, sectionChunk, sectionEmbedding } from '../db/schema/pg/vector'
import { CHUNKER_VERSION } from '../sync/chunks'
import { chunk } from '../utils/chunk'

/** OpenAI-compatible endpoint. Vendors differ in these values, never in code. */
export type EmbeddingConfig = {
  baseUrl: string
  apiKey: string
  model: string
}

// One request per batch keeps failures isolated and stays inside provider limits.
export const EMBEDDING_BATCH = 20
const EMBEDDING_INSERT_BATCH = 25
const EMBEDDING_CHECKPOINT_GROUPS = 100
const MAX_ATTEMPTS = 3

/**
 * The vector-space id stored in section_embeddings.model. Changing the
 * dimensions changes the space, so old vectors are never used with a new query.
 */
export function embeddingSpace(model: string): string {
  return `${model}@${EMBEDDING_DIMENSIONS}`
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function requestEmbeddings(
  config: EmbeddingConfig,
  texts: string[],
): Promise<{ vectors: number[][]; tokens: number }> {
  const url = `${config.baseUrl.replace(/\/+$/, '')}/embeddings`
  let lastError: unknown
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: config.model, input: texts }),
      })
      if (!response.ok) {
        throw new Error(`Embedding API ${response.status}: ${(await response.text()).slice(0, 300)}`)
      }
      const body = await response.json() as {
        data?: { embedding?: number[] }[]
        usage?: { prompt_tokens?: number; total_tokens?: number }
      }
      if (body.data?.length !== texts.length) {
        throw new Error(`Embedding API returned ${body.data?.length ?? 0} vectors for ${texts.length} inputs`)
      }
      const vectors = body.data.map((item) => {
        const vector = item.embedding
        if (!vector || vector.length !== EMBEDDING_DIMENSIONS) {
          throw new Error(`Embedding has ${vector?.length ?? 0} dimensions, expected ${EMBEDDING_DIMENSIONS}`)
        }
        return vector
      })
      const tokens = Number(body.usage?.prompt_tokens ?? body.usage?.total_tokens ?? 0) || 0
      return { vectors, tokens }
    } catch (error) {
      lastError = error
      if (attempt < MAX_ATTEMPTS) await sleep(2000 * attempt)
    }
  }
  throw lastError
}

export type EmbedOptions = {
  batchSize?: number
  onProgress?: (done: number, total: number) => void
  onUsage?: (usage: { tokens: number; requests: number }) => void
}

export async function embedTexts(
  config: EmbeddingConfig,
  texts: string[],
  options: EmbedOptions = {},
): Promise<number[][]> {
  const vectors: number[][] = []
  for (const batch of chunk(texts, options.batchSize ?? EMBEDDING_BATCH)) {
    const result = await requestEmbeddings(config, batch)
    vectors.push(...result.vectors)
    options.onUsage?.({ tokens: result.tokens, requests: 1 })
    options.onProgress?.(vectors.length, texts.length)
  }
  return vectors
}

export type EmbedMissingResult = {
  /** Distinct chunk texts in the head run that had no vector for this space. */
  pending: number
  inserted: number
  dryRun: boolean
}

/**
 * Embeds chunk texts of a run that have no vector in the current space.
 * Vectors are content-addressed: identical text is embedded once and reused
 * across runs and pages, so a rerun only does the work a crash left undone.
 */
export async function embedMissingChunks(
  input: SourceDbInput,
  runId: number,
  config: EmbeddingConfig,
  options: EmbedOptions & { dryRun?: boolean } = {},
): Promise<EmbedMissingResult> {
  const db = asSourceDb(input).db
  const space = embeddingSpace(config.model)

  const pending = await db.selectDistinct({
    contentHash: sectionChunk.contentHash,
    content: sectionChunk.content,
  }).from(pageRef)
    .innerJoin(sectionChunk, eq(sectionChunk.revisionId, pageRef.revisionId))
    .where(and(
      eq(pageRef.syncRunId, runId),
      eq(sectionChunk.chunkerVersion, CHUNKER_VERSION),
      notExists(db.select({ present: sql`1` }).from(sectionEmbedding).where(and(
        eq(sectionEmbedding.contentHash, sectionChunk.contentHash),
        eq(sectionEmbedding.model, space),
      ))),
    ))
  if (options.dryRun || pending.length === 0) {
    return { pending: pending.length, inserted: 0, dryRun: Boolean(options.dryRun) }
  }

  let inserted = 0
  let embeddedSoFar = 0
  for (const group of chunk(pending, EMBEDDING_CHECKPOINT_GROUPS)) {
    const vectors = await embedTexts(config, group.map((item) => item.content), {
      batchSize: options.batchSize,
      onProgress: options.onProgress
        ? (done) => options.onProgress!(embeddedSoFar + done, pending.length)
        : undefined,
    })
    embeddedSoFar += group.length

    const rows = group.map((item, index) => ({
      contentHash: item.contentHash,
      model: space,
      // drizzle's halfvec codec stringifies the array to pgvector's text form.
      embedding: vectors[index]!,
    }))
    for (const batch of chunk(rows, EMBEDDING_INSERT_BATCH)) {
      const written = await db.insert(sectionEmbedding).values(batch)
        .onConflictDoNothing()
        .returning({ contentHash: sectionEmbedding.contentHash })
      inserted += written.length
    }
  }
  return { pending: pending.length, inserted, dryRun: false }
}
