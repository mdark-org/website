import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  buildPgroongaQueries,
  extractKeywordTerms,
  parseDateBound,
  rerankDocuments,
  selectPassageWindow,
} from '../../packages/source/src/search/index.ts'
import { rerankConfig } from '@/lib/agent/models'

describe('keyword query extraction and PGroonga query building', () => {
  test('strips punctuation, PGroonga operators, and Chinese question stopwords', () => {
    expect(extractKeywordTerms('为什么 宝能系、火炬系 发生 争斗？')).toEqual(['宝能系', '火炬系', '发生', '争斗'])
    expect(extractKeywordTerms('a-b (test) +foo:bar')).toEqual(['a', 'b', 'test', 'foo', 'bar'])
  })

  test('falls back to raw tokens if every token is a stopword', () => {
    expect(extractKeywordTerms('为什么 如何')).toEqual(['为什么', '如何'])
  })

  test('quotes terms and expands known aliases for PGroonga &@~', () => {
    const terms = extractKeywordTerms('特朗普 OR 关税')
    const { andQuery, orQuery } = buildPgroongaQueries(terms)
    expect(andQuery).toBe('("特朗普" OR "川普" OR "trump") "OR" "关税"')
    expect(orQuery).toBe('("特朗普" OR "川普" OR "trump") OR "OR" OR "关税"')
  })

  test('returns null orQuery for a single term', () => {
    expect(buildPgroongaQueries(['火炬系'])).toEqual({
      andQuery: '"火炬系"',
      orQuery: null,
    })
  })
})

describe('selectPassageWindow', () => {
  test('returns short sections unmodified', () => {
    const text = '这是一段不超过窗口长度的短章节。'
    expect(selectPassageWindow(text, null, ['章节'], 1500)).toBe(text)
  })

  test('prefers the vector-matched chunk instead of truncating section head', () => {
    const head = '开头无关寒暄。'.repeat(300)
    const targetChunk = '这是第3000字之后才出现的火炬系法律诉讼关键证据段落。'
    const fullSection = `${head}\n\n${targetChunk}`
    const result = selectPassageWindow(fullSection, targetChunk, ['火炬系'], 1500)
    expect(result).toBe(targetChunk)
    expect(result).toContain('火炬系法律诉讼关键证据')
  })

  test('extracts keyword-centered slice for long keyword-only sections', () => {
    const padding = '普通背景描述文字。'.repeat(200)
    const middle = '此处重点讨论宝能系与火炬系的控制权法律诉讼细节。'
    const fullSection = `${padding}${middle}${padding}`
    const result = selectPassageWindow(fullSection, null, ['宝能系', '火炬系', '诉讼'], 600)
    expect(result).toContain('宝能系与火炬系的控制权法律诉讼细节')
    expect(result.length).toBeLessThanOrEqual(700)
  })
})

describe('rerankDocuments', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('maps relevance_score back to input indices', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      results: [
        { index: 1, relevance_score: 0.92 },
        { index: 0, relevance_score: 0.14 },
      ],
    }), { status: 200 })))

    const scores = await rerankDocuments(
      { baseUrl: 'https://api.example.com/v1', apiKey: 'test-key', model: 'Qwen/Qwen3-Reranker-4B' },
      '火炬系',
      ['doc0', 'doc1'],
    )
    expect(scores).toEqual([0.14, 0.92])
  })

  test('returns null on API error so caller falls back to RRF', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async () => new Response('rate limited', { status: 429 })))

    const scores = await rerankDocuments(
      { baseUrl: 'https://api.example.com/v1', apiKey: 'test-key', model: 'Qwen/Qwen3-Reranker-4B' },
      '火炬系',
      ['doc0', 'doc1'],
    )
    expect(scores).toBeNull()
  })
})

describe('rerankConfig', () => {
  test('falls back to embedding endpoint and key by default', () => {
    expect(rerankConfig({
      EMBEDDING_BASE_URL: 'https://api.siliconflow.cn/v1',
      EMBEDDING_API_KEY: 'sk-test',
    })).toEqual({
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiKey: 'sk-test',
      model: 'Qwen/Qwen3-Reranker-4B',
    })
  })

  test('disables reranking when RERANK_MODEL is empty string', () => {
    expect(rerankConfig({
      EMBEDDING_BASE_URL: 'https://api.siliconflow.cn/v1',
      EMBEDDING_API_KEY: 'sk-test',
      RERANK_MODEL: '',
    })).toBeUndefined()
  })
})

describe('parseDateBound', () => {
  test('expands YYYY, YYYY-MM, and YYYY-MM-DD to inclusive UTC boundaries', () => {
    expect(parseDateBound('2026', 'start')?.toISOString()).toBe('2026-01-01T00:00:00.000Z')
    expect(parseDateBound('2026', 'end')?.toISOString()).toBe('2026-12-31T23:59:59.999Z')
    expect(parseDateBound('2024-02', 'end')?.toISOString()).toBe('2024-02-29T23:59:59.999Z')
    expect(parseDateBound('2026-11-03', 'start')?.toISOString()).toBe('2026-11-03T00:00:00.000Z')
    expect(parseDateBound('2026-11-03', 'end')?.toISOString()).toBe('2026-11-03T23:59:59.999Z')
  })

  test('returns null for invalid dates', () => {
    expect(parseDateBound('2026-13', 'start')).toBeNull()
    expect(parseDateBound('2026-02-30', 'end')).toBeNull()
    expect(parseDateBound('', 'start')).toBeNull()
  })
})
