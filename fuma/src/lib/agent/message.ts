import type { InferUITool, Tool, UIMessage } from "ai";
import type { AIChatClientData } from "@fumadocs/ai-chat";
import type { ListRecentToolOutput, Passage, ReadPageToolOutput } from "./tools";

export type DateRangeInput = {
  from?: string;
  to?: string;
};

/**
 * Tool types mirrored for the client UI without importing server/database code.
 */
export type SearchTool = Tool<
  {
    query: string;
    queries?: string[];
    channel?: string;
    dateRange?: DateRangeInput;
    limit: number;
  },
  { passages: Passage[]; text: string }
>;

export type ReadPageTool = Tool<
  { url: string; heading?: string; offset: number },
  ReadPageToolOutput
>;

export type ListRecentTool = Tool<
  {
    channel?: string;
    dateRange?: DateRangeInput;
    query?: string;
    limit: number;
  },
  ListRecentToolOutput
>;

/**
 * One chat message. The panel sends a `client` data part with the page it was
 * opened from, so "this page" questions can name the page.
 */
export type AgentMessage = UIMessage<
  never,
  {
    client: AIChatClientData;
  },
  {
    search: InferUITool<SearchTool>;
    readPage: InferUITool<ReadPageTool>;
    listRecent: InferUITool<ListRecentTool>;
  }
>;
