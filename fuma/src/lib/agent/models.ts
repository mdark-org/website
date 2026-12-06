import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { wrapLanguageModel } from "ai";
import type { RerankConfig } from "@repo/source/search";
import { dsmlToolCallMiddleware } from "./dsml";
import type { ChatMetricsDataset } from "./observability";

export type ChatEnv = {
  NODE_ENV?: string;
  CHAT_BASE_URL?: string;
  CHAT_API_KEY?: string;
  CHAT_MODEL?: string;
  EMBEDDING_BASE_URL?: string;
  EMBEDDING_API_KEY?: string;
  EMBEDDING_MODEL?: string;
  RERANK_BASE_URL?: string;
  RERANK_API_KEY?: string;
  RERANK_MODEL?: string;
  CHAT_METRICS?: ChatMetricsDataset;
  BETTER_AUTH_SECRET?: string;
};

const DEFAULT_RERANK_MODEL = "Qwen/Qwen3-Reranker-4B";

/**
 * Standard OpenAI-compatible provider (works with OpenDesign, SiliconFlow, etc.).
 * Requires only CHAT_BASE_URL, CHAT_API_KEY, and CHAT_MODEL.
 */
export function createChatProvider(env: ChatEnv) {
  if (!env.CHAT_BASE_URL || !env.CHAT_API_KEY) {
    throw new Error("CHAT_BASE_URL and CHAT_API_KEY are required");
  }
  return createOpenAICompatible({
    name: "chat",
    baseURL: env.CHAT_BASE_URL.replace(/\/+$/, ""),
    apiKey: env.CHAT_API_KEY,
    includeUsage: true,
  });
}

export function chatModel(env: ChatEnv) {
  if (!env.CHAT_MODEL) {
    throw new Error("CHAT_MODEL is required");
  }
  return wrapLanguageModel({
    model: createChatProvider(env).chatModel(env.CHAT_MODEL),
    middleware: dsmlToolCallMiddleware(),
  });
}

/**
 * Resolves cross-encoder rerank config. Falls back to the embedding endpoint
 * and key when unset/empty; setting `RERANK_MODEL` to `""`, `"off"`, or `"none"` disables reranking.
 */
export function rerankConfig(env: ChatEnv): RerankConfig | undefined {
  const rawModel = env.RERANK_MODEL?.trim();
  if (rawModel === "" || /^(off|none|false)$/i.test(rawModel ?? "")) return undefined;
  const model = rawModel ?? DEFAULT_RERANK_MODEL;
  const baseUrl = env.RERANK_BASE_URL || env.EMBEDDING_BASE_URL || "";
  const apiKey = env.RERANK_API_KEY || env.EMBEDDING_API_KEY || "";
  if (!model || !baseUrl || !apiKey) return undefined;
  return { baseUrl, apiKey, model };
}
