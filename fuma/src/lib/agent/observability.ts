import type { LanguageModelUsage } from "ai";
import type { RetrieveMetrics } from "@repo/source/search";
import { sanitizeClientContext } from "./citations";
import { getClientIp } from "./rate-limit";

export type ChatOutcome =
  | "ok"
  | "aborted"
  | "rate_limited"
  | "bad_request"
  | "unavailable"
  | "error";

export type ToolCallCounts = {
  search: number;
  readPage: number;
  listRecent: number;
};

export type LlmUsageSummary = {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  usageAvailable: boolean;
};

export type ChatMetricEvent = {
  requestId: string;
  outcome: ChatOutcome;
  statusCode: number;
  errorCode: string;
  env: string;
  model: string;
  runId?: number;
  conversationId: string;
  sourceHash: string;
  sourceHost: string;
  uaClass: string;
  clientPath: string;
  turnCount: number;
  userChars: number;
  totalMs: number;
  ttftMs: number;
  stepCount: number;
  finishReason: string;
  toolCalls: ToolCallCounts;
  passageCount: number;
  llm: LlmUsageSummary;
  retrieval: RetrieveMetrics;
};

export type AnalyticsEngineDataPointLike = {
  indexes?: (ArrayBuffer | string | null)[];
  doubles?: number[];
  blobs?: (ArrayBuffer | string | null)[];
};

export type ChatMetricsDataset = {
  writeDataPoint: (event?: AnalyticsEngineDataPointLike) => void;
};

export type ChatMetricsSink = {
  dataset?: ChatMetricsDataset;
  log?: (line: string) => void;
};

const CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function sanitizeConversationId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  return CONVERSATION_ID_RE.test(trimmed) ? trimmed : "";
}

/**
 * Extracts `host + pathname` from `Referer` or `Origin` (without query params)
 * so external callers vs different doc pages can be distinguished without leaking secrets.
 */
export function extractSourceHost(request: Request): string {
  const referer = request.headers.get("referer")?.trim();
  if (referer) {
    try {
      const url = new URL(referer);
      return `${url.host}${url.pathname}`.slice(0, 120);
    } catch {
      // Ignore malformed referer headers.
    }
  }
  const origin = request.headers.get("origin")?.trim();
  if (origin) {
    try {
      return new URL(origin).host.slice(0, 120);
    } catch {
      return origin.slice(0, 120);
    }
  }
  return "direct";
}

export function classifyUserAgent(request: Request): string {
  const ua = (request.headers.get("user-agent") ?? "").toLowerCase();
  if (!ua) return "unknown";
  if (/bot|spider|crawler|slurp|bingpreview|headless/.test(ua)) return "bot";
  if (/curl|wget|httpie|python|node|undici|axios|postman|insomnia/.test(ua)) return "cli";
  if (/mobile|android|iphone|ipad/.test(ua)) return "mobile";
  if (/mozilla|chrome|safari|firefox|edg/.test(ua)) return "browser";
  return "other";
}

/**
 * Extracts the sanitized `/docs/...` path from the latest `user` message's
 * `data-client` part, if present.
 */
export function extractClientPath(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: unknown; parts?: unknown } | null;
    if (!msg || msg.role !== "user" || !Array.isArray(msg.parts)) continue;
    for (const part of msg.parts) {
      if (!part || typeof part !== "object") continue;
      const typed = part as { type?: unknown; data?: unknown };
      if (typed.type !== "data-client") continue;
      const { location } = sanitizeClientContext(typed.data);
      if (location) return location;
    }
    break;
  }
  return "";
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export async function hashClientIp(ip: string, salt = "mdark-o11y"): Promise<string> {
  if (!ip || ip === "local") return "local";
  try {
    const encoded = new TextEncoder().encode(`${salt}:${ip}`);
    const digest = await crypto.subtle.digest("SHA-256", encoded);
    const bytes = new Uint8Array(digest);
    let hex = "";
    for (let i = 0; i < 8; i++) {
      hex += bytes[i]!.toString(16).padStart(2, "0");
    }
    return hex;
  } catch {
    return fnv1aHex(`${salt}:${ip}`);
  }
}

function finiteOrZero(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

export function normalizeLlmUsage(usage?: Partial<LanguageModelUsage> | null): LlmUsageSummary {
  if (!usage) {
    return {
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      usageAvailable: false,
    };
  }
  const inputTokens = finiteOrZero(usage.inputTokens);
  const cacheReadTokens = finiteOrZero(usage.inputTokenDetails?.cacheReadTokens);
  const outputTokens = finiteOrZero(usage.outputTokens);
  const reasoningTokens = finiteOrZero(usage.outputTokenDetails?.reasoningTokens);
  const rawTotal = usage.totalTokens;
  const totalTokens =
    rawTotal !== undefined && Number.isFinite(rawTotal)
      ? finiteOrZero(rawTotal)
      : inputTokens + outputTokens;

  const usageAvailable =
    usage.inputTokens !== undefined ||
    usage.outputTokens !== undefined ||
    usage.totalTokens !== undefined;

  return {
    inputTokens,
    cacheReadTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    usageAvailable,
  };
}

export function sumStepUsages(
  steps: readonly { usage?: Partial<LanguageModelUsage> | null }[],
): LlmUsageSummary {
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let usageAvailable = false;

  for (const step of steps) {
    const normalized = normalizeLlmUsage(step.usage);
    if (!normalized.usageAvailable) continue;
    usageAvailable = true;
    inputTokens += normalized.inputTokens;
    cacheReadTokens += normalized.cacheReadTokens;
    outputTokens += normalized.outputTokens;
    reasoningTokens += normalized.reasoningTokens;
    totalTokens += normalized.totalTokens;
  }

  return {
    inputTokens,
    cacheReadTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    usageAvailable,
  };
}

/**
 * Analytics Engine slot schema (keep slot indices stable for SQL queries):
 * - index1:  sourceHash (anonymized IP hash or "local")
 * - blob1:   requestId
 * - blob2:   outcome ("ok" | "aborted" | "rate_limited" | "bad_request" | "unavailable" | "error")
 * - blob3:   conversationId
 * - blob4:   sourceHash
 * - blob5:   clientPath (/docs/...)
 * - blob6:   sourceHost (referer host+path or origin or "direct")
 * - blob7:   model
 * - blob8:   finishReason
 * - blob9:   errorCode
 * - blob10:  env (NODE_ENV)
 * - blob11:  uaClass ("browser" | "mobile" | "bot" | "cli" | "other" | "unknown")
 * - blob12:  runId
 * - double1:  statusCode
 * - double2:  turnCount
 * - double3:  userChars
 * - double4:  totalMs
 * - double5:  ttftMs
 * - double6:  stepCount
 * - double7:  totalToolCalls (search + readPage + listRecent)
 * - double8:  searchCalls
 * - double9:  readPageCalls
 * - double10: listRecentCalls
 * - double11: passageCount
 * - double12: inputTokens
 * - double13: cacheReadTokens
 * - double14: outputTokens
 * - double15: reasoningTokens
 * - double16: totalTokens
 * - double17: usageAvailable (1 or 0)
 * - double18: embeddingTokens
 * - double19: rerankCalls
 * - double20: rerankTokens
 */
export function toAnalyticsDataPoint(event: ChatMetricEvent): AnalyticsEngineDataPointLike {
  const totalTools =
    event.toolCalls.search + event.toolCalls.readPage + event.toolCalls.listRecent;

  return {
    indexes: [event.sourceHash || "unknown"],
    blobs: [
      event.requestId.slice(0, 64),
      event.outcome.slice(0, 32),
      event.conversationId.slice(0, 64),
      event.sourceHash.slice(0, 64),
      event.clientPath.slice(0, 200),
      event.sourceHost.slice(0, 120),
      event.model.slice(0, 80),
      event.finishReason.slice(0, 40),
      event.errorCode.slice(0, 64),
      event.env.slice(0, 32),
      event.uaClass.slice(0, 32),
      event.runId !== undefined ? String(event.runId) : "",
    ],
    doubles: [
      finiteOrZero(event.statusCode),
      finiteOrZero(event.turnCount),
      finiteOrZero(event.userChars),
      finiteOrZero(event.totalMs),
      finiteOrZero(event.ttftMs),
      finiteOrZero(event.stepCount),
      finiteOrZero(totalTools),
      finiteOrZero(event.toolCalls.search),
      finiteOrZero(event.toolCalls.readPage),
      finiteOrZero(event.toolCalls.listRecent),
      finiteOrZero(event.passageCount),
      finiteOrZero(event.llm.inputTokens),
      finiteOrZero(event.llm.cacheReadTokens),
      finiteOrZero(event.llm.outputTokens),
      finiteOrZero(event.llm.reasoningTokens),
      finiteOrZero(event.llm.totalTokens),
      event.llm.usageAvailable ? 1 : 0,
      finiteOrZero(event.retrieval.embeddingTokens),
      finiteOrZero(event.retrieval.rerankCalls),
      finiteOrZero(event.retrieval.rerankTokens),
    ],
  };
}

export function emitChatMetric(event: ChatMetricEvent, sink?: ChatMetricsSink): void {
  const log = sink?.log ?? console.log;
  try {
    log(JSON.stringify({ event: "chat.request", ...event }));
  } catch {
    // Never fail chat responses due to logging.
  }

  if (sink?.dataset) {
    try {
      sink.dataset.writeDataPoint(toAnalyticsDataPoint(event));
    } catch (error) {
      console.error("Failed to write Analytics Engine data point", error);
    }
  }
}

export function extractErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate =
    (error as { statusCode?: unknown; status?: unknown }).statusCode ??
    (error as { status?: unknown }).status;
  return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : undefined;
}

export function createChatMetricsTracker(options: {
  request: Request;
  env?: {
    NODE_ENV?: string;
    CHAT_MODEL?: string;
    CHAT_METRICS?: ChatMetricsDataset;
    BETTER_AUTH_SECRET?: string;
  };
  sink?: ChatMetricsSink;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const rawIp = getClientIp(options.request);
  const sink: ChatMetricsSink = options.sink ?? { dataset: options.env?.CHAT_METRICS };
  let flushed = false;
  let ttftRecorded = false;

  const state: ChatMetricEvent = {
    requestId: crypto.randomUUID(),
    outcome: "ok",
    statusCode: 200,
    errorCode: "",
    env: options.env?.NODE_ENV ?? "",
    model: options.env?.CHAT_MODEL ?? "",
    conversationId: "",
    sourceHash: rawIp === "local" ? "local" : fnv1aHex(rawIp),
    sourceHost: extractSourceHost(options.request),
    uaClass: classifyUserAgent(options.request),
    clientPath: "",
    turnCount: 0,
    userChars: 0,
    totalMs: 0,
    ttftMs: 0,
    stepCount: 0,
    finishReason: "",
    toolCalls: { search: 0, readPage: 0, listRecent: 0 },
    passageCount: 0,
    llm: normalizeLlmUsage(null),
    retrieval: {
      embeddingCalls: 0,
      embeddingCacheHits: 0,
      embeddingTokens: 0,
      rerankCalls: 0,
      rerankDocs: 0,
      rerankFallbacks: 0,
      rerankTokens: 0,
    },
  };

  let prepared = rawIp === "local";

  return {
    state,

    async prepare() {
      if (prepared) return;
      prepared = true;
      state.sourceHash = await hashClientIp(rawIp, options.env?.BETTER_AUTH_SECRET || "mdark-o11y");
    },

    setRunId(runId: number) {
      state.runId = runId;
    },

    setModel(model: string) {
      state.model = model;
    },

    setRequestMeta(meta: {
      conversationId?: string;
      clientPath?: string;
      turnCount?: number;
      userChars?: number;
    }) {
      if (meta.conversationId !== undefined) state.conversationId = meta.conversationId;
      if (meta.clientPath !== undefined) state.clientPath = meta.clientPath;
      if (meta.turnCount !== undefined) state.turnCount = meta.turnCount;
      if (meta.userChars !== undefined) state.userChars = meta.userChars;
    },

    recordToolCall(name: keyof ToolCallCounts) {
      state.toolCalls[name] += 1;
    },

    addRetrieveMetrics(metrics: RetrieveMetrics) {
      state.retrieval.embeddingCalls += metrics.embeddingCalls;
      state.retrieval.embeddingCacheHits += metrics.embeddingCacheHits;
      state.retrieval.embeddingTokens += metrics.embeddingTokens;
      state.retrieval.rerankCalls += metrics.rerankCalls;
      state.retrieval.rerankDocs += metrics.rerankDocs;
      state.retrieval.rerankFallbacks += metrics.rerankFallbacks;
      state.retrieval.rerankTokens += metrics.rerankTokens;
    },

    setPassageCount(count: number) {
      state.passageCount = count;
    },

    markFirstToken() {
      if (ttftRecorded) return;
      ttftRecorded = true;
      state.ttftMs = Math.max(0, Math.round(now() - startedAt));
    },

    incrementStep() {
      state.stepCount += 1;
    },

    setLlmResult(result: {
      finishReason?: string;
      stepCount?: number;
      usage?: Partial<LanguageModelUsage> | null;
      steps?: readonly { usage?: Partial<LanguageModelUsage> | null }[];
    }) {
      if (result.finishReason) state.finishReason = result.finishReason;
      if (result.stepCount !== undefined) state.stepCount = result.stepCount;
      const total = normalizeLlmUsage(result.usage);
      state.llm = total.usageAvailable
        ? total
        : result.steps
          ? sumStepUsages(result.steps)
          : total;
    },

    flush(override?: { outcome?: ChatOutcome; statusCode?: number; errorCode?: string }) {
      if (flushed) return;
      flushed = true;
      if (override?.outcome) state.outcome = override.outcome;
      if (override?.statusCode !== undefined) state.statusCode = override.statusCode;
      if (override?.errorCode !== undefined) state.errorCode = override.errorCode;
      state.totalMs = Math.max(0, Math.round(now() - startedAt));
      emitChatMetric(state, sink);
    },

    async flushAsync(override?: { outcome?: ChatOutcome; statusCode?: number; errorCode?: string }) {
      await this.prepare();
      this.flush(override);
    },
  };
}

export type ChatMetricsTracker = ReturnType<typeof createChatMetricsTracker>;
