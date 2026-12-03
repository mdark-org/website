export type PgSearchHit = {
  id: number;
  url: string;
  headingId: string | null;
  headingTitle: string | null;
  pageTitle: string;
  content: string;
};

export type PgSearchResult = {
  id: string;
  url: string;
  type: "page" | "heading" | "text";
  content: string;
};

// PGroonga emits `<span class="keyword">`; fumadocs renders hits as markdown
// with raw HTML enabled, so normalizing to `<mark>` gives the stock highlight.
export function normalizeHighlight(html: string): string {
  return html
    .replaceAll('<span class="keyword">', "<mark>")
    .replaceAll("</span>", "</mark>");
}

export function groupSearchHits(hits: PgSearchHit[]): PgSearchResult[] {
  const results: PgSearchResult[] = [];
  const seenUrls = new Set<string>();

  for (const hit of hits) {
    if (!seenUrls.has(hit.url)) {
      seenUrls.add(hit.url);
      results.push({ id: hit.url, url: hit.url, type: "page", content: hit.pageTitle });
    }
    results.push({
      id: String(hit.id),
      url: hit.headingId ? `${hit.url}#${hit.headingId}` : hit.url,
      type: "text",
      content: normalizeHighlight(hit.content),
    });
  }

  return results;
}
