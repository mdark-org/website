import type { UIMessageChunk } from "ai";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  CitationLinkifier,
  createCitationLinkTransform,
  encodeMarkdownUrl,
} from "@/lib/agent/citations";
import { loadDevMessages, saveDevMessages } from "@/lib/ai-chat";
import type { AgentMessage } from "@/lib/agent/message";
import type { Passage } from "@/lib/agent/tools";

const samplePassages: Passage[] = [
  {
    n: 1,
    url: "/docs/opinion/opinion_0001#案件梳理",
    title: "【高见1】宝火之争：胜者即是正义",
    heading: "案件梳理",
    channel: "高见",
    publishedAt: "2023-07-30",
    content: "test",
  },
  {
    n: 2,
    url: "/docs/slang/0001_0100/slang_0001#权力的游戏 (1)",
    title: "【讲点黑话1】",
    heading: "权力的游戏",
    channel: "讲点黑话",
    publishedAt: "2023-09-04",
    content: "test2",
  },
];

describe("CitationLinkifier", () => {
  test("linkifies [n] split across streaming chunks", () => {
    const linkifier = new CitationLinkifier(() => samplePassages);
    const out =
      linkifier.push("火炬系胜出[") +
      linkifier.push("1]") +
      linkifier.push("，细节见后文[2") +
      linkifier.push("]。") +
      linkifier.flush();

    expect(out).toBe(
      "火炬系胜出[[1]](/docs/opinion/opinion_0001#%E6%A1%88%E4%BB%B6%E6%A2%B3%E7%90%86)，" +
        "细节见后文[[2]](/docs/slang/0001_0100/slang_0001#%E6%9D%83%E5%8A%9B%E7%9A%84%E6%B8%B8%E6%88%8F%20%281%29)。",
    );
  });

  test("ignores unknown numbers, existing links, inline code, and fenced code", () => {
    const linkifier = new CitationLinkifier(() => samplePassages);
    const out =
      linkifier.push(
        "已链接 [1](/docs/x) 和数字 [99]，行内 `[1]`，\n```md\n代码块 [1]\n```\n正文 [1]。",
      ) + linkifier.flush();

    expect(out).toBe(
      "已链接 [1](/docs/x) 和数字 [99]，行内 `[1]`，\n```md\n代码块 [1]\n```\n正文 [[1]](/docs/opinion/opinion_0001#%E6%A1%88%E4%BB%B6%E6%A2%B3%E7%90%86)。",
    );
  });

  test("encodeMarkdownUrl escapes spaces and parentheses", () => {
    expect(encodeMarkdownUrl("/docs/a#b (1)")).toBe("/docs/a#b%20%281%29");
  });
});

describe("createCitationLinkTransform", () => {
  test("rewrites text deltas inline without emitting bottom data-sources cards", async () => {
    const input = new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue({ type: "text-start", id: "t1" });
        controller.enqueue({ type: "text-delta", id: "t1", delta: "结论[" });
        controller.enqueue({ type: "text-delta", id: "t1", delta: "1]。" });
        controller.enqueue({ type: "text-end", id: "t1" });
        controller.enqueue({ type: "finish", finishReason: "stop" });
        controller.close();
      },
    });

    const reader = input.pipeThrough(createCitationLinkTransform(() => samplePassages)).getReader();
    const chunks: UIMessageChunk[] = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
    }

    const deltas = chunks
      .filter((c): c is Extract<UIMessageChunk, { type: "text-delta" }> => c.type === "text-delta")
      .map((c) => c.delta)
      .join("");
    expect(deltas).toBe("结论[[1]](/docs/opinion/opinion_0001#%E6%A1%88%E4%BB%B6%E6%A2%B3%E7%90%86)。");
    expect(chunks.some((c) => (c as { type: string }).type === "data-sources")).toBe(false);
  });
});

describe("dev client chat cache", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("persists, restores, and clears messages via sessionStorage", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
    });

    const sample: AgentMessage[] = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "你好" }] },
    ];
    saveDevMessages(sample);
    expect(loadDevMessages()).toEqual(sample);

    saveDevMessages([]);
    expect(loadDevMessages()).toEqual([]);
  });

  test("returns empty array when stored JSON is corrupted", () => {
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: () => "{broken json",
      },
    });
    expect(loadDevMessages()).toEqual([]);
  });
});
