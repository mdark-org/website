import { and, desc, eq, gte, gt, ilike, inArray, lte, or, sql, type SQL } from 'drizzle-orm'
import { asSourceDb, type SourceDbInput } from '../db'
import { pageContent, pageRef, pageRevision, pageSection } from '../db/schema/pg/content'
import { datasource } from '../db/schema/pg/sync'
import { sectionChunk } from '../db/schema/pg/vector'
import { embedTexts, embeddingSpace, type EmbeddingConfig } from './embed'
import { rerankDocuments, type RerankConfig } from './rerank'

export type DateRangeFilter = {
  /** Inclusive lower bound: `YYYY`, `YYYY-MM`, `YYYY-MM-DD`, or ISO timestamp. */
  from?: string
  /** Inclusive upper bound: `YYYY`, `YYYY-MM`, `YYYY-MM-DD`, or ISO timestamp. */
  to?: string
}

export type RetrievedSection = {
  revisionId: string
  url: string
  pageTitle: string
  headingId: string | null
  headingTitle: string | null
  channel: string
  channelName: string
  publishedAt: string | null
  content: string
  /** Fusion or rerank score; higher is more relevant. */
  score: number
}

export type RetrieveMetrics = {
  embeddingCalls: number
  embeddingCacheHits: number
  embeddingTokens: number
  rerankCalls: number
  rerankDocs: number
  rerankFallbacks: number
  rerankTokens: number
}

export type RetrieveOptions = {
  limit?: number
  /** Skip the vector pass, for example when the embedding API is down. */
  keywordOnly?: boolean
  /** Optional cross-encoder reranker applied to top RRF candidates. */
  rerank?: RerankConfig
  /** Query string passed to the reranker (defaults to joined search queries). */
  rerankQuery?: string
  /** Restrict results to a channel/datasource (matches slug or display name). */
  channel?: string
  /** Restrict results to pages whose publication date falls in this range. */
  dateRange?: DateRangeFilter
  /** Optional per-call metrics callback for embedding and rerank consumption. */
  onMetrics?: (metrics: RetrieveMetrics) => void
}

export type ReadPageOptions = {
  heading?: string
  offset?: number
  maxChars?: number
}

export type ReadPageResult = {
  title: string
  markdown: string
  totalLength: number
  offset: number
  truncated: boolean
}

export type ListRecentOptions = {
  channel?: string
  dateRange?: DateRangeFilter
  query?: string
  limit?: number
}

export type ChannelInfo = {
  slug: string
  name: string
}

export type RecentPageItem = {
  url: string
  title: string
  channel: string
  channelName: string
  publishedAt: string | null
  headings: string[]
}

export type ListRecentResult = {
  pages: RecentPageItem[]
  channels: ChannelInfo[]
}

const VECTOR_CANDIDATES = 100
const FILTERED_VECTOR_CANDIDATES = 300
const KEYWORD_CANDIDATES = 50
const KEYWORD_AND_FALLBACK_THRESHOLD = 5
const DEFAULT_LIMIT = 15
const DEFAULT_RECENT_LIMIT = 10
const RERANK_POOL = 24
const RERANK_EXCERPT_CHARS = 600
const SIMILARITY_FLOOR = 0.4
const CONTENT_WINDOW = 1500
const MAX_CHUNK_WINDOW = 1800
const DEFAULT_READ_PAGE_CHARS = 15000
const RRF_K = 60
const MAX_QUERY_TERMS = 8
const UNDATED_CUTOFF = new Date('1971-01-01T00:00:00.000Z')

const EMBEDDING_CACHE_MAX = 256
const EMBEDDING_CACHE_TTL_MS = 10 * 60 * 1000

const STOPWORDS = new Set([
  '的', '了', '着', '过', '地', '得', '是', '在', '和', '与', '及', '及其', '或', '而', '但', '也', '都', '就',
  '又', '并', '并且', '对', '于', '从', '向', '为', '为了', '把', '被', '让', '给', '有', '会', '能', '可以', '可能',
  '一个', '一些', '这', '那', '这些', '那些', '我', '我们', '你', '你们', '他', '他们', '它', '它们',
  '什么', '为什么', '为何', '怎么', '怎样', '如何', '哪些', '哪个', '是否', '多少', '能不能', '会不会', '有没有', '是不是',
  '吗', '呢', '啊', '吧', '请问', '一下', '关于', '以及', '其中', '之', '所', '其', '者',
])

const ALIAS_GROUPS: readonly (readonly string[])[] = [
  ['特朗普', '川普', 'trump'],
  ['俄乌战争', '俄乌冲突'],
  ['新冠', '新型冠状病毒', 'covid'],
  ['人工智能', 'ai'],
  ['深度求索', 'deepseek'],
  ['spacex', '太空探索技术公司'],
  ['世卫组织', '世界卫生组织', 'who'],
  ['国际货币基金组织', 'imf'],
  ['国内生产总值', 'gdp'],
  ['居民消费价格指数', 'cpi'],
  ['首次公开募股', 'ipo'],
  ['房产税', '房地产税'],
  ['脸书', 'facebook'],
  ['推特', 'twitter'],
  ['谷歌', 'google'],
  ['苹果公司', 'apple'],
  ['抖音', 'tiktok'],
  ['阿里巴巴', '阿里'],
  ['延迟退休', '延退'],
  ['内塔尼亚胡', '内坦亚胡'],
]

const ALIASES = new Map<string, readonly string[]>(
  ALIAS_GROUPS.flatMap((group) => group.map((term) => [term, group] as const)),
)

type Candidate = { revisionId: string; sectionOrdinal: number }
type VectorCandidate = Candidate & { chunkOrdinal: number; similarity: number }

const keyOf = (row: Candidate) => `${row.revisionId}:${row.sectionOrdinal}`

type CacheEntry<T> = { value: T; expiresAt: number }

class LruTtlCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>()

  constructor(private readonly maxEntries: number, private readonly ttlMs: number) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (Date.now() > entry.expiresAt) {
      this.entries.delete(key)
      return undefined
    }
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, value: T): void {
    if (this.entries.has(key)) this.entries.delete(key)
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    this.entries.set(key, { value, expiresAt: Date.now() + this.ttlMs })
  }

  clear(): void {
    this.entries.clear()
  }
}

const embeddingCache = new LruTtlCache<number[]>(EMBEDDING_CACHE_MAX, EMBEDDING_CACHE_TTL_MS)

export function clearSearchCaches(): void {
  embeddingCache.clear()
}

/**
 * Parses a partial (`YYYY`, `YYYY-MM`, `YYYY-MM-DD`) or ISO date string into an
 * inclusive UTC boundary Date, or `null` if invalid.
 */
export function parseDateBound(raw: string | undefined, edge: 'start' | 'end'): Date | null {
  const value = raw?.trim()
  if (!value) return null

  const yearOnly = value.match(/^(\d{4})$/)
  if (yearOnly) {
    const year = Number(yearOnly[1])
    return edge === 'start'
      ? new Date(Date.UTC(year, 0, 1, 0, 0, 0, 0))
      : new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999))
  }

  const yearMonth = value.match(/^(\d{4})-(\d{2})$/)
  if (yearMonth) {
    const year = Number(yearMonth[1])
    const month = Number(yearMonth[2])
    if (month < 1 || month > 12) return null
    return edge === 'start'
      ? new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0))
      : new Date(Date.UTC(year, month, 0, 23, 59, 59, 999))
  }

  const yearMonthDay = value.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (yearMonthDay) {
    const year = Number(yearMonthDay[1])
    const month = Number(yearMonthDay[2])
    const day = Number(yearMonthDay[3])
    const parsed = edge === 'start'
      ? new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0))
      : new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999))
    if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
      return null
    }
    return parsed
  }

  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed : null
}

function formatPublishedDate(date: Date | null | undefined): string | null {
  if (!date || date.getTime() <= UNDATED_CUTOFF.getTime()) return null
  return date.toISOString().slice(0, 10)
}

function resolveFilters(channel?: string, dateRange?: DateRangeFilter) {
  const normalizedChannel = channel?.trim() || null
  const from = parseDateBound(dateRange?.from, 'start')
  const to = parseDateBound(dateRange?.to, 'end')
  const hasDateFilter = from !== null || to !== null
  return { channel: normalizedChannel, from, to, hasDateFilter }
}

/**
 * Normalizes a query into safe keyword terms for PGroonga `&@~`, stripping
 * query syntax operators and filler words when substantive terms remain.
 */
export function extractKeywordTerms(query: string): string[] {
  const cleaned = query
    .normalize('NFKC')
    .replace(/[(){}\[\]"'\\:+\-*~<>^|、，。！？；：（）【】《》“”‘’?!.,;/]+/g, ' ')
    .trim()
  if (!cleaned) return []

  const rawTokens = cleaned.split(/\s+/).filter(Boolean)
  const substantive = rawTokens.filter((token) => !STOPWORDS.has(token.toLowerCase()))
  const chosen = substantive.length > 0 ? substantive : rawTokens
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const token of chosen) {
    const lower = token.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    deduped.push(token)
    if (deduped.length >= MAX_QUERY_TERMS) break
  }
  return deduped
}

function quoteTerm(term: string): string {
  return `"${term.replace(/["\\]/g, '')}"`
}

function formatTermGroup(term: string): string {
  const aliases = ALIASES.get(term.toLowerCase())
  if (!aliases) return quoteTerm(term)
  return `(${aliases.map(quoteTerm).join(' OR ')})`
}

/**
 * Builds PGroonga `&@~` AND and OR query strings with alias expansion.
 * Each term is double-quoted so reserved tokens like `OR` or `-` stay literals.
 */
export function buildPgroongaQueries(terms: string[]): { andQuery: string | null; orQuery: string | null } {
  if (terms.length === 0) return { andQuery: null, orQuery: null }
  const groups = terms.map(formatTermGroup)
  return {
    andQuery: groups.join(' '),
    orQuery: groups.length >= 2 ? groups.join(' OR ') : null,
  }
}

function snapWindowBounds(text: string, start: number, end: number): { start: number; end: number } {
  const boundary = /[。！？!?\n]/
  let left = Math.max(0, start)
  let right = Math.min(text.length, end)
  if (left > 0) {
    for (let i = left; i < Math.min(text.length, left + 80); i++) {
      if (boundary.test(text[i]!)) {
        left = i + 1
        break
      }
    }
  }
  if (right < text.length) {
    for (let i = right; i > Math.max(left + 200, right - 80); i--) {
      if (boundary.test(text[i - 1]!)) {
        right = i
        break
      }
    }
  }
  return { start: left, end: right }
}

/**
 * Picks the most relevant text window for a section: prefers the vector-matched
 * chunk over truncating the section head, and otherwise centers around the
 * densest cluster of keyword hits in long sections.
 */
export function selectPassageWindow(
  sectionContent: string,
  matchedChunkContent: string | null,
  terms: string[],
  maxWindow: number = CONTENT_WINDOW,
): string {
  if (sectionContent.length <= maxWindow) return sectionContent
  if (matchedChunkContent) {
    if (matchedChunkContent.length <= MAX_CHUNK_WINDOW) return matchedChunkContent
    return extractBestKeywordSlice(matchedChunkContent, terms, maxWindow)
  }
  return extractBestKeywordSlice(sectionContent, terms, maxWindow)
}

function extractBestKeywordSlice(text: string, terms: string[], maxWindow: number): string {
  if (text.length <= maxWindow) return text
  const lowerText = text.toLowerCase()
  const lowerTerms = terms.map((t) => t.toLowerCase()).filter((t) => t.length > 0)
  const hits: { pos: number; termIdx: number }[] = []

  for (let termIdx = 0; termIdx < lowerTerms.length; termIdx++) {
    const term = lowerTerms[termIdx]!
    let from = 0
    while (from < lowerText.length) {
      const pos = lowerText.indexOf(term, from)
      if (pos === -1) break
      hits.push({ pos, termIdx })
      from = pos + term.length
    }
  }

  if (hits.length === 0) return text.slice(0, maxWindow)
  hits.sort((a, b) => a.pos - b.pos)

  // Sliding window to find the slice covering the most distinct terms (tie-break: total hits, earliest).
  let bestCenter = hits[0]!.pos
  let bestDistinct = 0
  let bestCount = 0
  let right = 0
  const counts = new Map<number, number>()
  for (let left = 0; left < hits.length; left++) {
    while (right < hits.length && hits[right]!.pos - hits[left]!.pos <= maxWindow * 0.7) {
      const idx = hits[right]!.termIdx
      counts.set(idx, (counts.get(idx) ?? 0) + 1)
      right++
    }
    const distinct = counts.size
    const total = right - left
    if (distinct > bestDistinct || (distinct === bestDistinct && total > bestCount)) {
      bestDistinct = distinct
      bestCount = total
      bestCenter = Math.floor((hits[left]!.pos + hits[right - 1]!.pos) / 2)
    }
    const leftIdx = hits[left]!.termIdx
    const nextCount = (counts.get(leftIdx) ?? 1) - 1
    if (nextCount <= 0) counts.delete(leftIdx)
    else counts.set(leftIdx, nextCount)
  }

  const rawStart = Math.max(0, Math.min(text.length - maxWindow, bestCenter - Math.floor(maxWindow / 2)))
  const rawEnd = Math.min(text.length, rawStart + maxWindow)
  const { start, end } = snapWindowBounds(text, rawStart, rawEnd)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end).trim()}${suffix}`
}

function addFusionScores(scores: Map<string, number>, rows: Candidate[]): void {
  rows.forEach((row, rank) => {
    const key = keyOf(row)
    scores.set(key, (scores.get(key) ?? 0) + 1 / (RRF_K + rank + 1))
  })
}

function dedupeVectorSections(rows: VectorCandidate[]): VectorCandidate[] {
  const best = new Map<string, VectorCandidate>()
  for (const row of rows) {
    const key = keyOf(row)
    const prev = best.get(key)
    if (!prev || row.similarity > prev.similarity) {
      best.set(key, row)
    }
  }
  return [...best.values()].sort((a, b) => b.similarity - a.similarity)
}

/**
 * Hybrid retrieval over the published head run: HNSW nearest neighbours on
 * section_chunks vectors and PGroonga `&@~` keyword matches on page_sections,
 * merged by reciprocal rank fusion and optionally refined by a cross-encoder
 * reranker, with channel and publication-date metadata filters.
 */
export class RetrievalRepo {
  private readonly db: ReturnType<typeof asSourceDb>['db']

  constructor(input: SourceDbInput) {
    this.db = asSourceDb(input).db
  }

  async retrieve(
    runId: number,
    query: string,
    embedding: EmbeddingConfig,
    options: RetrieveOptions = {},
  ): Promise<RetrievedSection[]> {
    return this.retrieveMany(runId, [query], embedding, options)
  }

  async retrieveMany(
    runId: number,
    rawQueries: string[],
    embedding: EmbeddingConfig,
    options: RetrieveOptions = {},
  ): Promise<RetrievedSection[]> {
    const queries = [...new Set(rawQueries.map((q) => q.trim()).filter(Boolean))]
    if (queries.length === 0) return []

    const limit = options.limit ?? DEFAULT_LIMIT
    const space = embeddingSpace(embedding.model)
    const filters = resolveFilters(options.channel, options.dateRange)

    const cachedVectors = new Map<string, number[]>()
    const missingQueries: string[] = []
    if (!options.keywordOnly) {
      for (const query of queries) {
        const cacheKey = `${space}:${query.normalize('NFKC')}`
        const hit = embeddingCache.get(cacheKey)
        if (hit) cachedVectors.set(query, hit)
        else missingQueries.push(query)
      }
    }

    const metrics: RetrieveMetrics = {
      embeddingCalls: 0,
      embeddingCacheHits: cachedVectors.size,
      embeddingTokens: 0,
      rerankCalls: 0,
      rerankDocs: 0,
      rerankFallbacks: 0,
      rerankTokens: 0,
    }

    const embedPromise: Promise<Map<string, number[]>> = options.keywordOnly || missingQueries.length === 0
      ? Promise.resolve(cachedVectors)
      : embedTexts(embedding, missingQueries, {
          onUsage: (usage) => {
            metrics.embeddingCalls += usage.requests
            metrics.embeddingTokens += usage.tokens
          },
        })
          .then((vectors) => {
            missingQueries.forEach((query, idx) => {
              const vector = vectors[idx]
              if (vector) {
                embeddingCache.set(`${space}:${query.normalize('NFKC')}`, vector)
                cachedVectors.set(query, vector)
              }
            })
            return cachedVectors
          })
          .catch((error) => {
            console.error('Embedding generation failed', error)
            return cachedVectors
          })

    const keywordPromise = Promise.all(
      queries.map(async (query) => {
        const terms = extractKeywordTerms(query)
        const rows = await this.keywordCandidates(runId, terms, filters).catch(() => [])
        return { terms, rows }
      }),
    )

    const [vectorsByQuery, keywordResults] = await Promise.all([embedPromise, keywordPromise])

    const vectorResults = await Promise.all(
      queries.map(async (query) => {
        const vector = vectorsByQuery.get(query)
        if (!vector) return [] as VectorCandidate[]
        return this.vectorCandidatesFromEmbedding(runId, space, vector, filters).catch((error) => {
          console.error('Vector retrieval failed', error)
          return [] as VectorCandidate[]
        })
      }),
    )

    const scores = new Map<string, number>()
    const bestChunkBySection = new Map<string, VectorCandidate>()
    for (const rows of vectorResults) {
      const deduped = dedupeVectorSections(rows)
      addFusionScores(scores, deduped)
      for (const row of deduped) {
        const key = keyOf(row)
        const prev = bestChunkBySection.get(key)
        if (!prev || row.similarity > prev.similarity) {
          bestChunkBySection.set(key, row)
        }
      }
    }

    const allTerms: string[] = []
    const seenTerms = new Set<string>()
    for (const { terms, rows } of keywordResults) {
      addFusionScores(scores, rows)
      for (const term of terms) {
        const lower = term.toLowerCase()
        if (!seenTerms.has(lower)) {
          seenTerms.add(lower)
          allTerms.push(term)
        }
      }
    }

    const useRerank = Boolean(options.rerank?.model && options.rerank?.baseUrl && options.rerank?.apiKey)
    const poolSize = useRerank ? Math.max(limit * 2, RERANK_POOL) : limit
    const ranked = [...scores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, poolSize)
    if (ranked.length === 0) {
      options.onMetrics?.(metrics)
      return []
    }

    const hydrated = await this.hydrate(
      runId,
      ranked.map(([key]) => key),
      bestChunkBySection,
      allTerms,
    )
    const rrfScoreByKey = new Map(ranked)
    let candidates = hydrated.map((section) => ({
      ...section,
      score: rrfScoreByKey.get(`${section.revisionId}:${section.sectionOrdinal}`) ?? 0,
    }))

    if (useRerank && candidates.length > 1) {
      const rerankQuery = (options.rerankQuery ?? queries.join(' ')).trim()
      const rerankDocs = candidates.map((item) => {
        const header = item.headingTitle ? `${item.pageTitle} › ${item.headingTitle}` : item.pageTitle
        return `${header}\n${item.content.slice(0, RERANK_EXCERPT_CHARS)}`
      })
      const rerankScores = await rerankDocuments(options.rerank!, rerankQuery, rerankDocs, {
        onUsage: (usage) => {
          metrics.rerankCalls += 1
          metrics.rerankDocs += usage.docsCount
          metrics.rerankTokens += usage.tokens
          if (usage.fallback) metrics.rerankFallbacks += 1
        },
      })
      if (rerankScores) {
        candidates = candidates
          .map((item, idx) => ({ ...item, score: rerankScores[idx] ?? 0 }))
          .sort((a, b) => b.score - a.score)
      }
    }

    options.onMetrics?.(metrics)
    return candidates.slice(0, limit).map(({ sectionOrdinal: _ordinal, ...section }) => section)
  }

  private filterSqlClauses(filters: ReturnType<typeof resolveFilters>): SQL {
    const parts: SQL[] = []
    if (filters.channel) {
      parts.push(sql`and (d.slug = ${filters.channel} or d.name = ${filters.channel})`)
    }
    if (filters.hasDateFilter) {
      // Undated documents use 1970-01-01 as a fallback; exclude them when filtering by date.
      parts.push(sql`and r.published_at > ${UNDATED_CUTOFF}`)
    }
    if (filters.from) {
      parts.push(sql`and r.published_at >= ${filters.from}`)
    }
    if (filters.to) {
      parts.push(sql`and r.published_at <= ${filters.to}`)
    }
    return parts.length > 0 ? sql.join(parts, sql` `) : sql``
  }

  private async vectorCandidatesFromEmbedding(
    runId: number,
    space: string,
    vector: number[],
    filters: ReturnType<typeof resolveFilters>,
  ): Promise<VectorCandidate[]> {
    const literal = `[${vector.join(',')}]`
    const hasFilter = Boolean(filters.channel || filters.hasDateFilter)
    const candidateLimit = hasFilter ? FILTERED_VECTOR_CANDIDATES : VECTOR_CANDIDATES
    const filterSql = this.filterSqlClauses(filters)
    // Run the nearest-neighbour scan on section_embeddings alone so the HNSW
    // index and top-N heapsort are eligible, then resolve chunks in the head run.
    const rows = await this.db.execute(sql`
      with top_vectors as (
        select e.content_hash,
               1 - (e.embedding <=> ${literal}::halfvec) as similarity
        from mdark.section_embeddings e
        where e.model = ${space}
        order by e.embedding <=> ${literal}::halfvec
        limit ${candidateLimit}
      )
      select c.revision_id as "revisionId",
             c.section_ordinal as "sectionOrdinal",
             c.chunk_ordinal as "chunkOrdinal",
             tv.similarity as "similarity"
      from top_vectors tv
      join mdark.section_chunks c on c.content_hash = tv.content_hash
      join mdark.page_ref r on r.revision_id = c.revision_id and r.sync_run_id = ${runId}
      join mdark.datasources d on d.id = r.datasource_id and d.sync_run_id = r.sync_run_id
      where tv.similarity >= ${SIMILARITY_FLOOR}
        ${filterSql}
      order by tv.similarity desc`)
    return rows as unknown as VectorCandidate[]
  }

  private async keywordCandidates(
    runId: number,
    terms: string[],
    filters: ReturnType<typeof resolveFilters>,
  ): Promise<Candidate[]> {
    const { andQuery, orQuery } = buildPgroongaQueries(terms)
    if (!andQuery) return []

    const andRows = await this.runPgroongaQuery(runId, andQuery, KEYWORD_CANDIDATES, filters)
    if (andRows.length >= KEYWORD_AND_FALLBACK_THRESHOLD || !orQuery) return andRows

    const orRows = await this.runPgroongaQuery(runId, orQuery, KEYWORD_CANDIDATES, filters)
    const merged: Candidate[] = [...andRows]
    const seen = new Set(andRows.map(keyOf))
    for (const row of orRows) {
      const key = keyOf(row)
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(row)
      if (merged.length >= KEYWORD_CANDIDATES) break
    }
    return merged
  }

  private async runPgroongaQuery(
    runId: number,
    condition: string,
    limit: number,
    filters: ReturnType<typeof resolveFilters>,
  ): Promise<Candidate[]> {
    const filterSql = this.filterSqlClauses(filters)
    const rows = await this.db.execute(sql`
      select s.revision_id as "revisionId", s.ordinal as "sectionOrdinal"
      from mdark.page_sections s
      join mdark.page_ref r on r.revision_id = s.revision_id and r.sync_run_id = ${runId}
      join mdark.datasources d on d.id = r.datasource_id and d.sync_run_id = r.sync_run_id
      where ARRAY[s.page_title, s.heading_title, s.content] &@~ pgroonga_condition(${condition}, weights => '{10,4,1}')
        ${filterSql}
      order by pgroonga_score(s.tableoid, s.ctid) desc
      limit ${limit}`)
    return rows as unknown as Candidate[]
  }

  /**
   * Hydrates ranked sections in score order, returning the matched vector chunk
   * or a keyword-centered slice for long sections rather than blindly taking
   * the opening characters.
   */
  private async hydrate(
    runId: number,
    keys: string[],
    bestChunkBySection: Map<string, VectorCandidate>,
    terms: string[],
  ): Promise<(Omit<RetrievedSection, 'score'> & { sectionOrdinal: number })[]> {
    const parsedKeys = keys.map((key) => {
      const [revisionId, ordinalStr] = key.split(':')
      return { key, revisionId: revisionId!, sectionOrdinal: Number(ordinalStr) }
    })
    const revisionIds = [...new Set(parsedKeys.map((item) => item.revisionId))]
    const chunkRevisionIds = [
      ...new Set(
        parsedKeys
          .filter((item) => bestChunkBySection.has(item.key))
          .map((item) => item.revisionId),
      ),
    ]

    const [sectionRows, chunkRows] = await Promise.all([
      this.db.select({
        revisionId: pageSection.revisionId,
        sectionOrdinal: pageSection.ordinal,
        url: pageRef.url,
        pageTitle: pageRevision.title,
        headingId: pageSection.headingId,
        headingTitle: pageSection.headingTitle,
        channel: datasource.slug,
        channelName: datasource.name,
        publishedAt: pageRef.publishedAt,
        content: pageSection.content,
      }).from(pageSection)
        .innerJoin(pageRef, and(eq(pageRef.revisionId, pageSection.revisionId), eq(pageRef.syncRunId, runId)))
        .innerJoin(datasource, and(eq(datasource.id, pageRef.datasourceId), eq(datasource.syncRunId, pageRef.syncRunId)))
        .innerJoin(pageRevision, eq(pageRevision.revisionId, pageSection.revisionId))
        .where(inArray(pageSection.revisionId, revisionIds)),
      chunkRevisionIds.length === 0
        ? Promise.resolve([])
        : this.db.select({
            revisionId: sectionChunk.revisionId,
            sectionOrdinal: sectionChunk.sectionOrdinal,
            chunkOrdinal: sectionChunk.chunkOrdinal,
            content: sectionChunk.content,
          }).from(sectionChunk)
            .where(inArray(sectionChunk.revisionId, chunkRevisionIds)),
    ])

    const sectionByKey = new Map(sectionRows.map((row) => [`${row.revisionId}:${row.sectionOrdinal}`, row]))
    const chunkByComposite = new Map(
      chunkRows.map((row) => [`${row.revisionId}:${row.sectionOrdinal}:${row.chunkOrdinal}`, row.content]),
    )

    return parsedKeys.flatMap(({ key, revisionId, sectionOrdinal }) => {
      const row = sectionByKey.get(key)
      if (!row) return []
      const bestChunk = bestChunkBySection.get(key)
      const matchedChunkContent = bestChunk
        ? (chunkByComposite.get(`${revisionId}:${sectionOrdinal}:${bestChunk.chunkOrdinal}`) ?? null)
        : null
      const content = selectPassageWindow(row.content, matchedChunkContent, terms)
      return [{
        revisionId: row.revisionId,
        sectionOrdinal: row.sectionOrdinal,
        url: row.url,
        pageTitle: row.pageTitle,
        headingId: row.headingId,
        headingTitle: row.headingTitle,
        channel: row.channel,
        channelName: row.channelName,
        publishedAt: formatPublishedDate(row.publishedAt),
        content,
      }]
    })
  }

  /**
   * Lists pages ordered newest-first with optional channel, date-range, and
   * title/description filtering, along with each page's section headings.
   */
  async listRecent(runId: number, options: ListRecentOptions = {}): Promise<ListRecentResult> {
    const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_RECENT_LIMIT, 25))
    const filters = resolveFilters(options.channel, options.dateRange)
    const searchKeyword = options.query?.trim()

    const channels = await this.db.select({
      slug: datasource.slug,
      name: datasource.name,
    }).from(datasource)
      .where(eq(datasource.syncRunId, runId))
      .orderBy(datasource.sortOrder, datasource.id)

    const conditions: SQL[] = [eq(pageRef.syncRunId, runId)]
    if (filters.channel) {
      conditions.push(or(eq(datasource.slug, filters.channel), eq(datasource.name, filters.channel))!)
    }
    if (filters.hasDateFilter) {
      conditions.push(gt(pageRef.publishedAt, UNDATED_CUTOFF))
    }
    if (filters.from) {
      conditions.push(gte(pageRef.publishedAt, filters.from))
    }
    if (filters.to) {
      conditions.push(lte(pageRef.publishedAt, filters.to))
    }
    if (searchKeyword) {
      const pattern = `%${searchKeyword}%`
      conditions.push(or(ilike(pageRevision.title, pattern), ilike(pageRevision.description, pattern))!)
    }

    const rows = await this.db.select({
      revisionId: pageRef.revisionId,
      url: pageRef.url,
      title: pageRevision.title,
      channel: datasource.slug,
      channelName: datasource.name,
      publishedAt: pageRef.publishedAt,
    }).from(pageRef)
      .innerJoin(datasource, and(eq(datasource.id, pageRef.datasourceId), eq(datasource.syncRunId, pageRef.syncRunId)))
      .innerJoin(pageRevision, eq(pageRevision.revisionId, pageRef.revisionId))
      .where(and(...conditions))
      .orderBy(
        desc(sql`${pageRef.publishedAt} > ${UNDATED_CUTOFF}`),
        desc(pageRef.publishedAt),
        desc(pageRef.url),
      )
      .limit(limit)

    if (rows.length === 0) return { pages: [], channels }

    const revisionIds = [...new Set(rows.map((r) => r.revisionId))]
    const headingRows = await this.db.select({
      revisionId: pageSection.revisionId,
      headingTitle: pageSection.headingTitle,
      ordinal: pageSection.ordinal,
    }).from(pageSection)
      .where(inArray(pageSection.revisionId, revisionIds))
      .orderBy(pageSection.revisionId, pageSection.ordinal)

    const headingsByRevision = new Map<string, string[]>()
    for (const h of headingRows) {
      if (!h.headingTitle) continue
      const list = headingsByRevision.get(h.revisionId) ?? []
      list.push(h.headingTitle)
      headingsByRevision.set(h.revisionId, list)
    }

    return {
      channels,
      pages: rows.map((row) => ({
        url: row.url,
        title: row.title,
        channel: row.channel,
        channelName: row.channelName,
        publishedAt: formatPublishedDate(row.publishedAt),
        headings: headingsByRevision.get(row.revisionId) ?? [],
      })),
    }
  }

  /**
   * Full Markdown of one page in the run, or a slice starting at a matching
   * heading or character offset for long pages.
   */
  async readPage(
    runId: number,
    url: string,
    options: ReadPageOptions = {},
  ): Promise<ReadPageResult | null> {
    const [row] = await this.db.select({ title: pageRevision.title, markdown: pageContent.markdown })
      .from(pageRef)
      .innerJoin(pageRevision, eq(pageRevision.revisionId, pageRef.revisionId))
      .innerJoin(pageContent, eq(pageContent.hash, pageRevision.contentHash))
      .where(and(eq(pageRef.syncRunId, runId), eq(pageRef.url, url)))
      .limit(1)
    if (!row) return null

    const full = row.markdown
    const maxChars = options.maxChars ?? DEFAULT_READ_PAGE_CHARS
    let offset = Math.max(0, Math.min(options.offset ?? 0, full.length))

    if (options.heading?.trim()) {
      const target = options.heading.trim().toLowerCase()
      const lines = full.split('\n')
      let pos = 0
      for (const line of lines) {
        const headingMatch = line.match(/^#{1,6}\s+(.+)$/)
        if (headingMatch && headingMatch[1]!.toLowerCase().includes(target)) {
          offset = pos
          break
        }
        pos += line.length + 1
      }
    }

    const slice = full.slice(offset, offset + maxChars)
    const truncated = offset + slice.length < full.length
    return {
      title: row.title,
      markdown: slice,
      totalLength: full.length,
      offset,
      truncated,
    }
  }
}
