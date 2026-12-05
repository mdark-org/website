/**
 * Section-level chunking for retrieval, aligned with BedtimeNews-Agent so both
 * indexes stay comparable. Paragraphs are packed up to the target size,
 * consecutive chunks of one section share a tail overlap, and fragments below
 * the minimum are dropped: short generic text ranks well for short queries
 * while carrying little information.
 *
 * Words count CJK characters one by one and Latin runs as one, so the limits
 * hold for both languages. Overlap never crosses a section: sections are
 * separate topics, and a tail from one dilutes the embedding of the next.
 *
 * Bump CHUNKER_VERSION when a parameter or the logic below changes. It is part
 * of the reuse key of section_chunks, so a bump rewrites every revision.
 */
export const CHUNKER_VERSION = 1
export const CHUNK_TARGET_WORDS = 1000
export const CHUNK_MAX_WORDS = 2500
export const CHUNK_MIN_WORDS = 50
export const CHUNK_OVERLAP_WORDS = 150

const WORD = /[一-鿿]|[a-zA-Z]+/g
const CJK = /[一-鿿]/g
const LATIN = /[a-zA-Z]+/g
// A sentence or line end, used to start and stop cuts at readable places.
const BOUNDARY = /[。！？；.!?;\n]/
const FENCE = /^(?:\s*>?\s*)(?:```|~~~)/

export type ChunkOptions = {
  targetWords?: number
  maxWords?: number
  minWords?: number
  overlapWords?: number
}

export function countWords(text: string): number {
  return (text.match(CJK)?.length ?? 0) + (text.match(LATIN)?.length ?? 0)
}

/**
 * Paragraphs, split on blank lines but never inside a fenced code block: a
 * chunk that cuts a fence in half shows up broken in the answer and in the
 * citation snippet.
 */
function splitParagraphs(text: string): string[] {
  const paragraphs: string[] = []
  let current: string[] = []
  let fenced = false
  for (const line of text.split('\n')) {
    if (FENCE.test(line)) fenced = !fenced
    if (!fenced && line.trim() === '') {
      if (current.length > 0) paragraphs.push(current.join('\n').trim())
      current = []
      continue
    }
    current.push(line)
  }
  if (current.length > 0) paragraphs.push(current.join('\n').trim())
  return paragraphs.filter(Boolean)
}

/** Index just past the next boundary within reach, or `at` when there is none. */
function advanceToBoundary(text: string, at: number): number {
  const found = text.slice(at, at + 120).search(BOUNDARY)
  return found === -1 ? at : at + found + 1
}

/**
 * Last `words` words of a paragraph, moved forward to the next sentence or line
 * break so the overlap does not open mid-clause.
 */
function tailWords(text: string, words: number): string {
  if (words <= 0) return ''
  const spans = [...text.matchAll(WORD)]
  if (spans.length <= words) return text
  const start = advanceToBoundary(text, spans[spans.length - words]!.index!)
  return text.slice(start).trim()
}

/**
 * Tail of a chunk for the next chunk's overlap. Whole trailing paragraphs are
 * used: an arbitrary cut can start inside a fenced code block and leave it
 * unbalanced in the next chunk. A single oversized trailing paragraph is
 * trimmed at a sentence break instead, or skipped when it holds a fence.
 */
function tailOverlap(text: string, words: number): string {
  if (words <= 0) return ''
  const parts = splitParagraphs(text)
  const picked: string[] = []
  let total = 0
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!
    // Stop once the target is met, and never let one paragraph double it.
    if (picked.length > 0 && (total >= words || total + countWords(part) > words * 2)) break
    picked.unshift(part)
    total += countWords(part)
    if (total >= words) break
  }
  if (picked.length === 0) return ''
  if (total > words * 2) {
    const part = picked[0]!
    return FENCE.test(part) ? '' : tailWords(part, words)
  }
  return picked.join('\n\n')
}

/**
 * A single paragraph above the maximum is cut into pieces of about `words`
 * words. It is the only case that ignores fences: a long block still has to
 * fit the embedding model.
 */
function splitOversizedParagraph(paragraph: string, words: number): string[] {
  const pieces: string[] = []
  let rest = paragraph
  while (countWords(rest) > words) {
    const cut = advanceToBoundary(rest, [...rest.matchAll(WORD)][words]!.index!)
    if (cut === 0) break
    pieces.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut)
  }
  if (rest.trim()) pieces.push(rest.trim())
  return pieces
}

export function splitSectionIntoChunks(content: string, options: ChunkOptions = {}): string[] {
  const target = options.targetWords ?? CHUNK_TARGET_WORDS
  const max = options.maxWords ?? CHUNK_MAX_WORDS
  const min = options.minWords ?? CHUNK_MIN_WORDS
  const overlap = options.overlapWords ?? CHUNK_OVERLAP_WORDS

  const text = content.trim()
  if (!text) return []
  const words = countWords(text)
  // A section that fits the maximum embeds as one piece: its topic context
  // stays in a single vector.
  if (words <= max) return words >= min ? [text] : []

  const paragraphs = splitParagraphs(text)
    .flatMap((paragraph) => countWords(paragraph) > max ? splitOversizedParagraph(paragraph, target) : [paragraph])

  const chunks: string[] = []
  let current: string[] = []
  let currentWords = 0
  for (const paragraph of paragraphs) {
    const paragraphWords = countWords(paragraph)
    if (current.length > 0 && currentWords + paragraphWords > target) {
      const packed = current.join('\n\n')
      chunks.push(packed)
      const tail = tailOverlap(packed, overlap)
      current = tail ? [tail, paragraph] : [paragraph]
      currentWords = countWords(tail) + paragraphWords
    } else {
      current.push(paragraph)
      currentWords += paragraphWords
    }
  }
  if (current.length > 0) chunks.push(current.join('\n\n'))

  return chunks.map((chunk) => chunk.trim()).filter((chunk) => countWords(chunk) >= min)
}

export type PlannedChunk = {
  sectionOrdinal: number
  chunkOrdinal: number
  content: string
}

/** Chunks of a revision, ordered by (section, position within the section). */
export function chunkSections(
  sections: readonly { ordinal: number; content: string }[],
  options: ChunkOptions = {},
): PlannedChunk[] {
  return [...sections]
    .sort((a, b) => a.ordinal - b.ordinal)
    .flatMap((section) =>
      splitSectionIntoChunks(section.content, options).map((content, chunkOrdinal) => ({
        sectionOrdinal: section.ordinal,
        chunkOrdinal,
        content,
      })))
}
