import { structure } from 'fumadocs-core/mdx-plugins'
import type { NewPageSection, PageSections } from '../db/schema/pg/content.ts'

export const SECTION_PARSER_VERSION = 1

type Section = {
  revisionId: string;
  content: string;
  ordinal: number;
  headingId?: string | null | undefined;
  headingTitle?: string | null | undefined;
}

// Some sources wrap the whole document in one fenced block. structure() would
// see no headings or text, so unwrap the fence before parsing.
function unwrapDocumentFence(markdown: string): string {
  const match = markdown.trim().match(/^```[^\n]*\n([\s\S]*)\n```$/)
  return match ? match[1] : markdown
}

// 将 content 按 section 拆分。
export function parsePageSections(input: {
  revisionId: string
  markdown: string
}): Section[] {
  const { revisionId, markdown } = input
  const data = structure(unwrapDocumentFence(markdown))
  const headingIds = new Set(data.headings.map((heading) => heading.id))
  const contentsByHeading = new Map<string | null, string[]>()

  for (const item of data.contents) {
    // structure() gives content under a heading with empty text the id "-1",
    // which never appears in data.headings. Keep it at page level.
    const headingId = item.heading != null && headingIds.has(item.heading) ? item.heading : null
    const contents = contentsByHeading.get(headingId)
    if (contents) contents.push(item.content)
    else contentsByHeading.set(headingId, [item.content])
  }

  const sections: PageSections = []
  const appendSection = (headingId: string | null, headingTitle: string | null) => {
    const contents = contentsByHeading.get(headingId)
    if (!contents) return

    const content = contents.map((item) => item.trim()).filter(Boolean).join('\n\n')
    if (!content) return

    const section: NewPageSection = {
      revisionId,
      headingId,
      headingTitle,
      content,
      ordinal: sections.length,
    }
    sections.push(section)
  }
  appendSection(null, null)
  data.headings.forEach(heading => appendSection(heading.id, heading.content))
  return sections
}
