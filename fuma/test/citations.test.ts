import type { UIMessageChunk } from "ai";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  ChatMarkdown,
  collectCitations,
  collectCitationsPerMessage,
  collectClientPagesPerMessage,
} from "@/components/chat-markdown";
import { sanitizeClientContext } from "@/lib/agent/chat";
import {
  CitationSanitizer,
  createCitationLinkTransform,
  encodeMarkdownUrl,
} from "@/lib/agent/citations";
import type { AgentMessage } from "@/lib/agent/message";
import type { Passage } from "@/lib/agent/tools";
import { loadDevMessages, saveDevMessages } from "@/lib/ai-chat";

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

describe("CitationSanitizer", () => {
  test("preserves plain [n] and strips accidental [[n]](url) or [n](url) wrappers for known passages", () => {
    const sanitizer = new CitationSanitizer(() => samplePassages);
    const out =
      sanitizer.push("火炬系胜出[[1]") +
      sanitizer.push("](/docs/opinion/opinion_0001#案件梳理)，") +
      sanitizer.push("细节见[2](/docs/slang/0001_0100/slang_0001)与[1]。") +
      sanitizer.flush();

    expect(out).toBe("火炬系胜出[1]，细节见[2]与[1]。");
  });

  test("preserves named title links, unknown numbers, inline code, and fenced code", () => {
    const sanitizer = new CitationSanitizer(() => samplePassages);
    const out =
      sanitizer.push(
        "参考[【高见1】](/docs/opinion/opinion_0001)和[99](/docs/x)，行内 `[[1]](/docs/a)`，\n```md\n[[1]](/docs/b)\n```\n结论[1]。",
      ) + sanitizer.flush();

    expect(out).toBe(
      "参考[【高见1】](/docs/opinion/opinion_0001)和[99](/docs/x)，行内 `[[1]](/docs/a)`，\n```md\n[[1]](/docs/b)\n```\n结论[1]。",
    );
  });

  test("encodeMarkdownUrl escapes spaces and parentheses", () => {
    expect(encodeMarkdownUrl("/docs/a#b (1)")).toBe("/docs/a#b%20%281%29");
  });
});

describe("createCitationLinkTransform", () => {
  test("keeps clean [n] markers without emitting bottom data-sources cards", async () => {
    const input = new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue({ type: "text-start", id: "t1" });
        controller.enqueue({ type: "text-delta", id: "t1", delta: "结论[[1]](/docs/opinion/" });
        controller.enqueue({ type: "text-delta", id: "t1", delta: "opinion_0001)。" });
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
    expect(deltas).toBe("结论[1]。");
    expect(chunks.some((c) => (c as { type: string }).type === "data-sources")).toBe(false);
  });
});

describe("ChatMarkdown & collectCitations", () => {
  test("renders known [n] as superscript badge links while skipping code and unknown numbers", () => {
    const map = collectCitations([
      {
        type: "tool-search",
        toolCallId: "tc1",
        state: "output-available",
        input: { query: "test" },
        output: { passages: samplePassages, text: "" },
      },
    ] as AgentMessage["parts"]);

    const html = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        text: "关键转折[1][2]与[99]，行内 `[1]`。",
        live: false,
        citations: map,
      }),
    );

    expect(html).toContain('href="/docs/opinion/opinion_0001#案件梳理"');
    expect(html).toContain('href="/docs/slang/0001_0100/slang_0001#权力的游戏 (1)"');
    expect(html).toContain(">1</a>");
    expect(html).toContain(">2</a>");
    expect(html).toContain("[99]");
    expect(html).toContain("<code>[1]</code>");
    expect(html).not.toContain("[[1]]");
  });

  test("collectCitationsPerMessage retains earlier turn citations for follow-up answers", () => {
    const messages: AgentMessage[] = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "第一轮" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-search",
            toolCallId: "tc1",
            state: "output-available",
            input: { query: "q1" },
            output: { passages: samplePassages, text: "" },
          } as AgentMessage["parts"][number],
          { type: "text", text: "第一轮结论[1]。" },
        ],
      },
      { id: "u2", role: "user", parts: [{ type: "text", text: "追问细节" }] },
      {
        id: "a2",
        role: "assistant",
        parts: [{ type: "text", text: "补充第一轮中的依据[2]。" }],
      },
      { id: "u3", role: "user", parts: [{ type: "text", text: "再搜一期" }] },
      {
        id: "a3",
        role: "assistant",
        parts: [
          {
            type: "tool-search",
            toolCallId: "tc2",
            state: "output-available",
            input: { query: "q2" },
            output: {
              passages: [{ ...samplePassages[0]!, n: 3, url: "/docs/opinion/opinion_0002" }],
              text: "",
            },
          } as AgentMessage["parts"][number],
          { type: "text", text: "综合前文[1]与新结果[3]。" },
        ],
      },
    ];

    const perMsg = collectCitationsPerMessage(messages);
    expect(perMsg.get("a2")?.get(2)?.url).toBe("/docs/slang/0001_0100/slang_0001#权力的游戏 (1)");
    expect(perMsg.get("a3")?.get(1)?.url).toBe("/docs/opinion/opinion_0001#案件梳理");
    expect(perMsg.get("a3")?.get(3)?.url).toBe("/docs/opinion/opinion_0002");
  });

  test("collects readPage passages and resolves [当前页面] to clickable client URL", () => {
    const readPassage: Passage = {
      n: 1,
      url: "/docs/btnews/0501_0600/btnews_0541",
      title: "【睡前消息541】选举结果分析",
      heading: null,
      channel: "",
      publishedAt: null,
      content: "test",
    };
    const messages: AgentMessage[] = [
      {
        id: "u1",
        role: "user",
        parts: [
          {
            type: "data-client",
            data: {
              title: "【睡前消息541】选举结果分析",
              location: "https://mdark.org/docs/btnews/0501_0600/btnews_0541",
            },
          },
          { type: "text", text: "总结这页" },
        ],
      },
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-readPage",
            toolCallId: "rp1",
            state: "output-available",
            input: { url: "/docs/btnews/0501_0600/btnews_0541", offset: 0 },
            output: { found: true, url: "/docs/btnews/0501_0600/btnews_0541", passage: readPassage, text: "" },
          } as AgentMessage["parts"][number],
          { type: "text", text: "结论见[1]，也兼容[当前页面]，行内 `[当前页面]`。" },
        ],
      },
    ];

    const citations = collectCitationsPerMessage(messages).get("a1")!;
    const currentPage = collectClientPagesPerMessage(messages).get("a1");
    expect(citations.get(1)?.url).toBe("/docs/btnews/0501_0600/btnews_0541");
    expect(currentPage?.location).toBe("/docs/btnews/0501_0600/btnews_0541");

    const html = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        text: "结论见[1]，也兼容[当前页面]，行内 `[当前页面]`。",
        live: false,
        citations,
        currentPage,
      }),
    );

    expect(html).toContain('href="/docs/btnews/0501_0600/btnews_0541"');
    expect(html).toContain(">1</a>");
    expect(html).toContain(">当前页面</a>");
    expect(html).toContain("<code>[当前页面]</code>");
  });
});

describe("sanitizeClientContext", () => {
  test("accepts full location.href URLs under /docs/ as well as relative paths", () => {
    expect(
      sanitizeClientContext({
        title: "【高见】储能新时代",
        location: "https://preview.mdark.org/docs/opinion/opinion_26_11_03?foo=1#top",
      }),
    ).toEqual({
      title: "【高见】储能新时代",
      location: "/docs/opinion/opinion_26_11_03",
    });

    expect(
      sanitizeClientContext({
        title: "首页",
        location: "https://preview.mdark.org/",
      }),
    ).toEqual({
      title: "首页",
      location: undefined,
    });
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
