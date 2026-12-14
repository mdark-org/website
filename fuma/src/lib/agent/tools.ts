import { tool } from "ai";
import { z } from "zod";
import type { SourceDbInput } from "@repo/source";
import {
  RetrievalRepo,
  type EmbeddingConfig,
  type RecentPageItem,
  type RerankConfig,
  type RetrieveMetrics,
} from "@repo/source/search";

export type AgentContext = {
  db: SourceDbInput;
  runId: number;
  embedding: EmbeddingConfig;
  rerank?: RerankConfig;
  initialPassageNumber?: number;
  onToolCall?: (toolName: "search" | "readPage" | "listRecent") => void;
  onRetrieveMetrics?: (metrics: RetrieveMetrics) => void;
};

export type Passage = {
  /** Global citation number, stable across several search calls in one turn. */
  n: number;
  url: string;
  title: string;
  heading: string | null;
  channel: string;
  publishedAt: string | null;
  content: string;
};

export type ReadPageToolOutput = {
  found: boolean;
  url: string;
  title?: string;
  heading?: string;
  offset?: number;
  chunkLength?: number;
  totalLength?: number;
  truncated?: boolean;
  passage?: Passage;
  text: string;
};

export type ListRecentToolOutput = {
  pages: RecentPageItem[];
  channels: { slug: string; name: string }[];
  text: string;
};

const dateRangeSchema = z
  .object({
    from: z
      .string()
      .regex(/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/)
      .optional()
      .describe("Start date inclusive: YYYY, YYYY-MM, or YYYY-MM-DD"),
    to: z
      .string()
      .regex(/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/)
      .optional()
      .describe("End date inclusive: YYYY, YYYY-MM, or YYYY-MM-DD"),
  })
  .optional()
  .describe("Optional publication date range filter");

function normalizeDocsUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let pathname = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      pathname = new URL(trimmed).pathname;
    } catch {
      return null;
    }
  }
  pathname = pathname.split("#", 1)[0]!.split("?", 1)[0]!.replace(/\/+$/, "");
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  return pathname.startsWith("/docs/") ? pathname : null;
}

/**
 * Tools the model may call. Retrieval is a tool rather than a pre-step so the
 * model can supply complementary queries in one batch, filter by channel or
 * date range, browse recent episodes, or read a specific page in detail.
 */
export function createTools(ctx: AgentContext) {
  const repo = new RetrievalRepo(ctx.db);
  let counter = ctx.initialPassageNumber ?? 0;
  // A second search usually re-finds the first one's results; repeating them
  // costs prompt tokens and gives the same section two numbers.
  const seen = new Map<string, number>();
  const collectedPassages: Passage[] = [];

  const search = tool({
    description:
      "Search the MDARK archive for passages that answer the question. " +
      "The corpus is Chinese tech, finance and open-source podcast transcripts. " +
      "Provide a short keyword-rich primary `query`, and optionally 1-4 complementary `queries` " +
      "(aliases, subtopics, or alternative phrasings) to search together in one fast batch. " +
      "Use `channel` or `dateRange` when the user asks about a specific show or time period.",
    inputSchema: z.object({
      query: z.string().min(2).max(200).describe("Primary search terms, not a full sentence"),
      queries: z
        .array(z.string().min(2).max(200))
        .max(4)
        .optional()
        .describe("Optional 1-4 complementary queries searched in parallel"),
      channel: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe("Optional channel slug or name (e.g. 'opinion', 'slang', '高见', '讲点黑话')"),
      dateRange: dateRangeSchema,
      limit: z.number().int().min(1).max(50).default(12).describe("Passages to return (use 12-50 for broad topics)"),
    }),
    execute: async ({ query, queries, channel, dateRange, limit }) => {
      ctx.onToolCall?.("search");
      const searchQueries = [query, ...(queries ?? [])];
      const sections = await repo.retrieveMany(ctx.runId, searchQueries, ctx.embedding, {
        limit,
        channel,
        dateRange,
        rerank: ctx.rerank,
        rerankQuery: searchQueries.join(" "),
        onMetrics: ctx.onRetrieveMetrics,
      });
      const passages: Passage[] = [];
      for (const section of sections) {
        const url = section.headingId ? `${section.url}#${section.headingId}` : section.url;
        const known = seen.get(url);
        if (known !== undefined) continue;
        const n = ++counter;
        seen.set(url, n);
        const passage: Passage = {
          n,
          url,
          title: section.pageTitle,
          heading: section.headingTitle,
          channel: section.channelName || section.channel,
          publishedAt: section.publishedAt,
          content: section.content,
        };
        passages.push(passage);
        collectedPassages.push(passage);
      }
      if (passages.length === 0) return { passages, text: "No matching passages." };
      const text = passages
        .map((passage) => {
          const date = passage.publishedAt ? ` (${passage.publishedAt})` : "";
          return `[${passage.n}] ${passage.title}${passage.heading ? ` › ${passage.heading}` : ""}${date}\nurl: ${passage.url}\n${passage.content}`;
        })
        .join("\n\n---\n\n");
      return { passages, text };
    },
  });

  const listRecent = tool({
    description:
      "Browse archive episodes ordered newest-first with optional channel, date range, and title filter. " +
      "Use this when the user asks about recent episodes, what a channel covered in a time period, " +
      "or needs episode titles/topics before reading or searching.",
    inputSchema: z.object({
      channel: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe("Optional channel slug or name (e.g. 'opinion', 'slang', '高见', '讲点黑话')"),
      dateRange: dateRangeSchema,
      query: z.string().min(1).max(100).optional().describe("Optional title/summary substring filter"),
      limit: z.number().int().min(1).max(50).default(10).describe("Episodes to list (up to 50)"),
    }),
    execute: async ({ channel, dateRange, query, limit }): Promise<ListRecentToolOutput> => {
      ctx.onToolCall?.("listRecent");
      const result = await repo.listRecent(ctx.runId, { channel, dateRange, query, limit });
      const channelHint = result.channels.map((c) => `${c.name}(${c.slug})`).join("、");
      if (result.pages.length === 0) {
        return {
          ...result,
          text: `No matching episodes found. Available channels: ${channelHint || "none"}.`,
        };
      }
      const lines = result.pages.map((page, index) => {
        const date = page.publishedAt ?? "未知日期";
        const topics = page.headings.length > 0 ? `\n  小节：${page.headings.join(" / ")}` : "";
        return `${index + 1}. [${page.title}](${page.url}) · ${page.channelName} · ${date}${topics}`;
      });
      return {
        ...result,
        text: `可用栏目：${channelHint}\n\n${lines.join("\n")}`,
      };
    },
  });

  const readPage = tool({
    description:
      "Read the Markdown of one archive page using an exact /docs/... url returned by search, listRecent, " +
      "or 「当前页面」. NEVER guess or construct a URL from a title or channel name—call search or listRecent first " +
      "if you do not have the exact url. Pass `heading` to jump directly to a topic or `offset` to continue reading.",
    inputSchema: z.object({
      url: z
        .string()
        .min(6)
        .max(300)
        .describe("Exact /docs/... path returned by search, listRecent, or 「当前页面」 (never guess from title/channel)"),
      heading: z.string().optional().describe("Optional section heading to jump to"),
      offset: z.number().int().min(0).default(0).describe("Character offset for reading further"),
    }),
    execute: async ({ url, heading, offset }): Promise<ReadPageToolOutput> => {
      ctx.onToolCall?.("readPage");
      const normalizedUrl = normalizeDocsUrl(url);
      if (!normalizedUrl) {
        return {
          found: false,
          url,
          text: `Invalid page path ${url}; expected an exact /docs/... path from search, listRecent, or 「当前页面」.`,
        };
      }
      const page = await repo.readPage(ctx.runId, normalizedUrl, { heading, offset });
      if (!page) {
        return {
          found: false,
          url: normalizedUrl,
          text: `Page ${normalizedUrl} is not in the archive. Do not guess URLs; call search or listRecent first to obtain the exact /docs/... url.`,
        };
      }
      // Assign one stable `[n]` citation per page URL across paginated reads so
      // readPage evidence renders as clickable superscript badges just like search.
      let n = seen.get(normalizedUrl);
      let passage = n !== undefined ? collectedPassages.find((p) => p.n === n) : undefined;
      if (!passage) {
        n = ++counter;
        seen.set(normalizedUrl, n);
        passage = {
          n,
          url: normalizedUrl,
          title: page.title,
          heading: heading ?? null,
          channel: "",
          publishedAt: null,
          content: page.markdown.slice(0, 300),
        };
        collectedPassages.push(passage);
      }
      const end = page.offset + page.markdown.length;
      const suffix = page.truncated
        ? `\n\n[truncated at ${end}/${page.totalLength}; call readPage with offset=${end} to read more]`
        : "";
      return {
        found: true,
        url: normalizedUrl,
        title: page.title,
        heading,
        offset: page.offset,
        chunkLength: page.markdown.length,
        totalLength: page.totalLength,
        truncated: page.truncated,
        passage,
        text: `[${passage.n}] # [${page.title}](${normalizedUrl})\nurl: ${normalizedUrl}\n\n${page.markdown}${suffix}`,
      };
    },
  });

  return {
    search,
    listRecent,
    readPage,
    getPassages: (): readonly Passage[] => collectedPassages,
  };
}
