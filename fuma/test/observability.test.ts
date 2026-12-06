import { simulateReadableStream, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, test } from "vitest";
import type { SourceDbInput } from "@repo/source";
import { handleChat, type ChatEnv } from "@/lib/agent/chat";
import {
  classifyUserAgent,
  createChatMetricsTracker,
  extractClientPath,
  extractSourceHost,
  hashClientIp,
  normalizeLlmUsage,
  sanitizeConversationId,
  sumStepUsages,
  toAnalyticsDataPoint,
  type AnalyticsEngineDataPointLike,
  type ChatMetricsDataset,
} from "@/lib/agent/observability";

function makeCaptureDataset() {
  const points: AnalyticsEngineDataPointLike[] = [];
  const dataset: ChatMetricsDataset = {
    writeDataPoint(point) {
      if (point) points.push(point);
    },
  };
  return { points, dataset };
}

describe("chat observability helpers", () => {
  test("sanitizes conversation ids and extracts safe source metadata", () => {
    expect(sanitizeConversationId(" conv_123-abc ")).toBe("conv_123-abc");
    expect(sanitizeConversationId("bad id with spaces")).toBe("");
    expect(sanitizeConversationId("x".repeat(65))).toBe("");

    const browserReq = new Request("https://mdark.org/api/chat", {
      method: "POST",
      headers: {
        referer: "https://mdark.org/docs/opinion/opinion_0001?secret=1",
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/130.0.0.0",
      },
    });
    expect(extractSourceHost(browserReq)).toBe("mdark.org/docs/opinion/opinion_0001");
    expect(classifyUserAgent(browserReq)).toBe("browser");

    const cliReq = new Request("https://mdark.org/api/chat", {
      method: "POST",
      headers: {
        "user-agent": "curl/8.7.1",
      },
    });
    expect(extractSourceHost(cliReq)).toBe("direct");
    expect(classifyUserAgent(cliReq)).toBe("cli");
  });

  test("extracts sanitized client path from latest user data-client part", () => {
    const messages = [
      {
        id: "u1",
        role: "user",
        parts: [
          {
            type: "data-client",
            data: { location: "https://mdark.org/docs/slang/ep01?foo=bar#top", title: "测试" },
          },
          { type: "text", text: "总结这一页" },
        ],
      },
    ];
    expect(extractClientPath(messages)).toBe("/docs/slang/ep01");
  });

  test("hashes client IPs consistently without exposing raw IP", async () => {
    const hash1 = await hashClientIp("203.0.113.42", "salt");
    const hash2 = await hashClientIp("203.0.113.42", "salt");
    const other = await hashClientIp("203.0.113.43", "salt");
    expect(hash1).toHaveLength(16);
    expect(hash1).toBe(hash2);
    expect(hash1).not.toBe(other);
    expect(hash1).not.toContain("203.0.113");
    expect(await hashClientIp("local")).toBe("local");
  });

  test("normalizes and sums multi-step LLM usage including cached and reasoning tokens", () => {
    expect(normalizeLlmUsage(null).usageAvailable).toBe(false);

    const summed = sumStepUsages([
      {
        usage: {
          inputTokens: 1200,
          inputTokenDetails: { noCacheTokens: 400, cacheReadTokens: 800, cacheWriteTokens: 0 },
          outputTokens: 60,
          outputTokenDetails: { textTokens: 40, reasoningTokens: 20 },
          totalTokens: undefined,
        },
      },
      {
        usage: {
          inputTokens: 1500,
          inputTokenDetails: { noCacheTokens: 500, cacheReadTokens: 1000, cacheWriteTokens: 0 },
          outputTokens: 300,
          outputTokenDetails: { textTokens: 250, reasoningTokens: 50 },
          totalTokens: 1800,
        },
      },
    ]);

    expect(summed).toEqual({
      inputTokens: 2700,
      cacheReadTokens: 1800,
      outputTokens: 360,
      reasoningTokens: 70,
      totalTokens: 3060,
      usageAvailable: true,
    });
  });

  test("tracker records TTFT, tools, retrieval metrics, and flushes exactly once", () => {
    let clock = 1000;
    const { points, dataset } = makeCaptureDataset();
    const logs: string[] = [];

    const tracker = createChatMetricsTracker({
      request: new Request("https://mdark.org/api/chat", {
        method: "POST",
        headers: {
          "cf-connecting-ip": "198.51.100.7",
          origin: "https://mdark.org",
          "user-agent": "Mozilla/5.0 Chrome/130.0",
        },
      }),
      env: { NODE_ENV: "production", CHAT_MODEL: "deepseek-v4.1-flash" },
      sink: { dataset, log: (line) => logs.push(line) },
      now: () => clock,
    });

    tracker.setRunId(42);
    tracker.setRequestMeta({
      conversationId: "conv-abc",
      clientPath: "/docs/opinion/opinion_0001",
      turnCount: 3,
      userChars: 28,
    });
    tracker.recordToolCall("search");
    tracker.recordToolCall("readPage");
    tracker.addRetrieveMetrics({
      embeddingCalls: 1,
      embeddingCacheHits: 1,
      embeddingTokens: 19,
      rerankCalls: 1,
      rerankDocs: 12,
      rerankFallbacks: 0,
      rerankTokens: 840,
    });
    tracker.setPassageCount(6);
    tracker.incrementStep();

    clock = 1450;
    tracker.markFirstToken();
    clock = 1800;
    tracker.markFirstToken();

    clock = 2600;
    tracker.setLlmResult({
      finishReason: "stop",
      stepCount: 2,
      usage: {
        inputTokens: 3000,
        inputTokenDetails: { noCacheTokens: 1000, cacheReadTokens: 2000, cacheWriteTokens: 0 },
        outputTokens: 450,
        outputTokenDetails: { textTokens: 400, reasoningTokens: 50 },
        totalTokens: 3450,
      },
    });
    tracker.flush({ outcome: "ok", statusCode: 200 });
    tracker.flush({ outcome: "error", statusCode: 500 });

    expect(logs).toHaveLength(1);
    expect(points).toHaveLength(1);

    const parsed = JSON.parse(logs[0]!) as { event: string; totalMs: number; ttftMs: number };
    expect(parsed.event).toBe("chat.request");
    expect(parsed.ttftMs).toBe(450);
    expect(parsed.totalMs).toBe(1600);

    const dp = toAnalyticsDataPoint(tracker.state);
    expect(dp.blobs?.[1]).toBe("ok");
    expect(dp.blobs?.[2]).toBe("conv-abc");
    expect(dp.blobs?.[4]).toBe("/docs/opinion/opinion_0001");
    expect(dp.blobs?.[6]).toBe("deepseek-v4.1-flash");
    expect(dp.blobs?.[11]).toBe("42");
    expect(dp.doubles?.[0]).toBe(200);
    expect(dp.doubles?.[1]).toBe(3);
    expect(dp.doubles?.[3]).toBe(1600);
    expect(dp.doubles?.[4]).toBe(450);
    expect(dp.doubles?.[5]).toBe(2);
    expect(dp.doubles?.[6]).toBe(2);
    expect(dp.doubles?.[11]).toBe(3000);
    expect(dp.doubles?.[12]).toBe(2000);
    expect(dp.doubles?.[13]).toBe(450);
    expect(dp.doubles?.[14]).toBe(50);
    expect(dp.doubles?.[15]).toBe(3450);
    expect(dp.doubles?.[16]).toBe(1);
    expect(dp.doubles?.[17]).toBe(19);
    expect(dp.doubles?.[18]).toBe(1);
    expect(dp.doubles?.[19]).toBe(840);
  });

  test("handleChat emits Analytics Engine data points for early 400/503 exits", async () => {
    const { points, dataset } = makeCaptureDataset();
    const dummyDb = {} as SourceDbInput;
    const baseEnv: ChatEnv = {
      NODE_ENV: "test",
      CHAT_BASE_URL: "https://example.com/v1",
      CHAT_API_KEY: "test_chat",
      CHAT_MODEL: "test-model",
      EMBEDDING_BASE_URL: "https://example.com/v1",
      EMBEDDING_API_KEY: "test_emb",
      EMBEDDING_MODEL: "test-emb",
      CHAT_METRICS: dataset,
    };

    const badJsonReq = new Request("https://example.com/api/chat", {
      method: "POST",
      body: "{bad",
    });
    const badJsonRes = await handleChat(badJsonReq, { db: dummyDb, runId: 9, env: baseEnv });
    expect(badJsonRes.status).toBe(400);

    const longReq = new Request("https://example.com/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId: "conv-long-1",
        messages: [
          {
            id: "u1",
            role: "user",
            parts: [{ type: "text", text: "字".repeat(2001) }],
          } satisfies UIMessage,
        ],
      }),
    });
    const longRes = await handleChat(longReq, { db: dummyDb, runId: 9, env: baseEnv });
    expect(longRes.status).toBe(400);

    expect(points).toHaveLength(2);
    expect(points[0]?.blobs?.[1]).toBe("bad_request");
    expect(points[0]?.blobs?.[8]).toBe("invalid_json");
    expect(points[0]?.doubles?.[0]).toBe(400);

    expect(points[1]?.blobs?.[1]).toBe("bad_request");
    expect(points[1]?.blobs?.[2]).toBe("conv-long-1");
    expect(points[1]?.blobs?.[8]).toBe("message_too_long");
    expect(points[1]?.doubles?.[1]).toBe(1);
    expect(points[1]?.doubles?.[2]).toBe(2001);
  });

  test("handleChat emits full LLM usage and TTFT on streamed completion and abort", async () => {
    const { points, dataset } = makeCaptureDataset();
    const dummyDb = {} as SourceDbInput;
    const baseEnv: ChatEnv = {
      NODE_ENV: "production",
      CHAT_BASE_URL: "https://example.com/v1",
      CHAT_API_KEY: "test_chat",
      CHAT_MODEL: "deepseek-v4.1-flash",
      EMBEDDING_BASE_URL: "https://example.com/v1",
      EMBEDDING_API_KEY: "test_emb",
      EMBEDDING_MODEL: "test-emb",
      CHAT_METRICS: dataset,
    };

    const okModel = new MockLanguageModelV3({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "你好" },
            { type: "text-end", id: "t1" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 500, noCache: 200, cacheRead: 300, cacheWrite: 0 },
                outputTokens: { total: 40, text: 35, reasoning: 5 },
              },
            },
          ],
        }),
      }),
    });

    const okReq = new Request("https://mdark.org/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "cf-connecting-ip": "198.51.100.99",
        referer: "https://mdark.org/docs/opinion/ep1",
        "user-agent": "Mozilla/5.0 Chrome/130.0",
      },
      body: JSON.stringify({
        conversationId: "conv-stream-ok",
        messages: [
          {
            id: "u1",
            role: "user",
            parts: [
              { type: "data-client", data: { location: "https://mdark.org/docs/opinion/ep1", title: "测试" } },
              { type: "text", text: "你好" },
            ],
          } satisfies UIMessage,
        ],
      }),
    });

    const okRes = await handleChat(okReq, { db: dummyDb, runId: 12, env: baseEnv, model: okModel });
    expect(okRes.status).toBe(200);
    await okRes.text();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(points).toHaveLength(1);
    expect(points[0]?.blobs?.[1]).toBe("ok");
    expect(points[0]?.blobs?.[2]).toBe("conv-stream-ok");
    expect(points[0]?.blobs?.[4]).toBe("/docs/opinion/ep1");
    expect(points[0]?.blobs?.[5]).toBe("mdark.org/docs/opinion/ep1");
    expect(points[0]?.blobs?.[7]).toBe("stop");
    expect(points[0]?.doubles?.[0]).toBe(200);
    expect(points[0]?.doubles?.[5]).toBe(1); // stepCount
    expect(points[0]?.doubles?.[11]).toBe(500); // inputTokens
    expect(points[0]?.doubles?.[12]).toBe(300); // cacheReadTokens
    expect(points[0]?.doubles?.[13]).toBe(40); // outputTokens
    expect(points[0]?.doubles?.[14]).toBe(5); // reasoningTokens
    expect(points[0]?.doubles?.[15]).toBe(540); // totalTokens
    expect(points[0]?.doubles?.[16]).toBe(1); // usageAvailable

    // Simulate client abort while streaming.
    const abortController = new AbortController();
    const slowModel = new MockLanguageModelV3({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "t1" });
            controller.enqueue({ type: "text-delta", id: "t1", delta: "先说" });
            setTimeout(() => abortController.abort("user_stopped"), 5);
          },
        }),
      }),
    });

    const abortReq = new Request("https://mdark.org/api/chat", {
      method: "POST",
      signal: abortController.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId: "conv-stream-abort",
        messages: [
          {
            id: "u1",
            role: "user",
            parts: [{ type: "text", text: "随便问问" }],
          } satisfies UIMessage,
        ],
      }),
    });

    const abortRes = await handleChat(abortReq, { db: dummyDb, runId: 12, env: baseEnv, model: slowModel });
    expect(abortRes.status).toBe(200);
    await abortRes.text().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(points).toHaveLength(2);
    expect(points[1]?.blobs?.[1]).toBe("aborted");
    expect(points[1]?.blobs?.[2]).toBe("conv-stream-abort");
    expect(points[1]?.doubles?.[0]).toBe(499);
  });
});
