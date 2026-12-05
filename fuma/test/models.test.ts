import { describe, expect, test } from "vitest";
import { chatModel, rerankConfig } from "@/lib/agent/models";

describe("chatModel provider configuration", () => {
  test("uses standard OpenAI-compatible baseURL, apiKey, and model without extra adaptation", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = {};
      new Headers(init?.headers).forEach((value, key) => {
        capturedHeaders[key] = value;
      });
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "resp_1",
          object: "chat.completion",
          created: 1700000000,
          model: "test-model",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const model = chatModel({
        CHAT_BASE_URL: "https://api.opendesign.example/v1/",
        CHAT_API_KEY: "od_test_key",
        CHAT_MODEL: "deepseek-v4.1-flash",
      });
      await model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      });

      expect(capturedUrl).toBe("https://api.opendesign.example/v1/chat/completions");
      expect(capturedHeaders.authorization).toBe("Bearer od_test_key");
      expect(capturedHeaders["x-opencode-session"]).toBeUndefined();
      expect(capturedBody.model).toBe("deepseek-v4.1-flash");
      expect(capturedBody.reasoning_effort).toBeUndefined();
      expect(capturedBody.enable_thinking).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("requires CHAT_BASE_URL, CHAT_API_KEY, and CHAT_MODEL", () => {
    expect(() => chatModel({ CHAT_BASE_URL: "", CHAT_API_KEY: "k", CHAT_MODEL: "m" })).toThrow();
    expect(() => chatModel({ CHAT_BASE_URL: "https://example.com/v1", CHAT_API_KEY: "", CHAT_MODEL: "m" })).toThrow();
    expect(() => chatModel({ CHAT_BASE_URL: "https://example.com/v1", CHAT_API_KEY: "k", CHAT_MODEL: "" })).toThrow();
  });

  test("rerankConfig falls back to EMBEDDING_* on empty strings and disables on off/empty model", () => {
    expect(
      rerankConfig({
        EMBEDDING_BASE_URL: "https://api.siliconflow.cn/v1",
        EMBEDDING_API_KEY: "emb_key",
        RERANK_BASE_URL: "",
        RERANK_API_KEY: "",
      }),
    ).toEqual({
      baseUrl: "https://api.siliconflow.cn/v1",
      apiKey: "emb_key",
      model: "Qwen/Qwen3-Reranker-4B",
    });

    expect(
      rerankConfig({
        EMBEDDING_BASE_URL: "https://api.siliconflow.cn/v1",
        EMBEDDING_API_KEY: "emb_key",
        RERANK_MODEL: "off",
      }),
    ).toBeUndefined();
  });
});
