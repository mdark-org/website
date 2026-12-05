import { expect, test } from 'vitest'
import { CHUNK_MAX_WORDS, CHUNK_MIN_WORDS, CHUNK_TARGET_WORDS, chunkSections, countWords, splitSectionIntoChunks } from '../../packages/source/src/sync/chunks.ts'

const words = (count: number, prefix = 'word') => Array.from({ length: count }, (_, i) => `${prefix}${i}`).join(' ')
const paragraphs = (count: number, size: number) => Array.from({ length: count }, (_, i) => words(size, `p${i}w`)).join('\n\n')

test('counts CJK characters and Latin words separately', () => {
  expect(countWords('hello world')).toBe(2)
  expect(countWords('你好世界')).toBe(4)
  expect(countWords('使用 Bun 运行')).toBe(5)
  expect(countWords('```\nconst a = 1\n```')).toBe(2)
})

test('a section under the maximum stays one chunk', () => {
  const content = paragraphs(3, 200)
  expect(splitSectionIntoChunks(content)).toEqual([content])
})

test('a section under the minimum is dropped', () => {
  expect(splitSectionIntoChunks(words(CHUNK_MIN_WORDS - 1))).toEqual([])
  expect(splitSectionIntoChunks('太短了。')).toEqual([])
})

test('a section over the maximum is packed up to the target and loses no paragraph', () => {
  const content = paragraphs(10, 400)
  expect(countWords(content)).toBeGreaterThan(CHUNK_MAX_WORDS)
  const chunks = splitSectionIntoChunks(content)
  expect(chunks.length).toBeGreaterThan(1)
  for (const chunk of chunks) expect(countWords(chunk)).toBeLessThanOrEqual(CHUNK_TARGET_WORDS * 1.5)
  for (let i = 0; i < 10; i++) expect(chunks.join('\n')).toContain(`p${i}w0 `)
})

test('overlap repeats the tail of the previous chunk', () => {
  const content = paragraphs(10, 400)
  const chunks = splitSectionIntoChunks(content, { overlapWords: 150 })
  // The last words of one chunk reappear at the start of the next.
  const tail = chunks[0]!.split(/\s/).slice(-10).join(' ')
  expect(chunks[1]!.startsWith(chunks[0]!.split(/\s/)[0]!)).toBe(false)
  expect(chunks[1]!).toContain(tail)
})

test('overlap is empty when disabled', () => {
  const content = paragraphs(10, 400)
  const chunks = splitSectionIntoChunks(content, { overlapWords: 0 })
  const head = chunks[0]!.slice(0, 10)
  for (let i = 1; i < chunks.length; i++) expect(chunks[i]!.startsWith(head)).toBe(false)
})

test('a paragraph above the maximum is cut on its own', () => {
  const chunks = splitSectionIntoChunks(words(3000), { targetWords: 500, maxWords: 800, overlapWords: 50 })
  expect(chunks.length).toBeGreaterThan(1)
  for (const chunk of chunks) expect(countWords(chunk)).toBeLessThanOrEqual(600)
})

test('a fenced code block is never split', () => {
  const code = '```ts\n' + words(300) + '\n```'
  const content = `${words(600, 'before')}\n\n${code}\n\n${words(600, 'after')}`
  const chunks = splitSectionIntoChunks(content, { targetWords: 700, maxWords: 900, overlapWords: 20 })
  expect(chunks).toHaveLength(3)
  expect(chunks[1]).toContain(code)
  expect(chunks[0]!.includes('```')).toBe(false)
  expect(chunks[2]!.includes('```')).toBe(false)
})

test('chunks carry the section and position they came from', () => {
  const sections = [
    { ordinal: 0, content: words(200) },
    { ordinal: 1, content: paragraphs(10, 400) },
  ]
  const planned = chunkSections(sections)
  expect(planned.filter((chunk) => chunk.sectionOrdinal === 0)).toHaveLength(1)
  const second = planned.filter((chunk) => chunk.sectionOrdinal === 1)
  expect(second.length).toBeGreaterThan(1)
  expect(second.map((chunk) => chunk.chunkOrdinal)).toEqual(second.map((_, i) => i))
})
