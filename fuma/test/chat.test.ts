import type { UIMessage } from "ai";
import { describe, expect, test } from "vitest";
import type { SourceDbInput } from "@repo/source";
import {
  MAX_CONVERSATION_TURNS,
  MAX_USER_MESSAGE_CHARS,
  countUserTurns,
  extractUserTextLength,
  handleChat,
  maxPassageNumber,
  slimHistoricalToolOutputs,
  type ChatEnv,
} from "@/lib/agent/chat";

const dummyDb = {} as SourceDbInput;
const dummyEnv: ChatEnv = {
  CHAT_BASE_URL: "https://example.com/v1",
  CHAT_API_KEY: "test_chat",
  CHAT_MODEL: "test-model",
  EMBEDDING_BASE_URL: "https://example.com/v1",
  EMBEDDING_API_KEY: "test_emb",
  EMBEDDING_MODEL: "test-emb",
};

function makeUserMessage(id: string, text: string): UIMessage {
  return {
    id,
    role: "user",
    parts: [{ type: "text", text }],
  };
}

describe("chat conversation limits & helpers", () => {
  test("counts Unicode characters accurately for 2000-char limit", () => {
    expect(extractUserTextLength(makeUserMessage("u1", "问".repeat(2000)))).toBe(2000);
    expect(extractUserTextLength(makeUserMessage("u2", "  问".repeat(1) + "😀"))).toBe(2);
  });

  test("rejects single user message exceeding 2000 chars with 400", async () => {
    const req = new Request("https://example.com/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [makeUserMessage("u1", "问".repeat(MAX_USER_MESSAGE_CHARS + 1))],
      }),
    });

    const res = await handleChat(req, { db: dummyDb, runId: 1, env: dummyEnv });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("2000 字");
  });

  test("rejects conversations exceeding 20 user turns with 400", async () => {
    const messages: UIMessage[] = [];
    for (let i = 0; i < MAX_CONVERSATION_TURNS + 1; i++) {
      messages.push(makeUserMessage(`u${i}`, `问题 ${i}`));
      if (i < MAX_CONVERSATION_TURNS) {
        messages.push({ id: `a${i}`, role: "assistant", parts: [{ type: "text", text: `回答 ${i}` }] });
      }
    }
    expect(countUserTurns(messages)).toBe(21);

    const req = new Request("https://example.com/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages }),
    });

    const res = await handleChat(req, { db: dummyDb, runId: 1, env: dummyEnv });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("20 轮");
  });

  test("maxPassageNumber extracts highest passage n across previous turns", () => {
    const messages = [
      makeUserMessage("u1", "问题1"),
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-search",
            toolCallId: "t1",
            state: "output-available",
            input: { query: "q1" },
            output: { passages: [{ n: 1 }, { n: 12 }], text: "" },
          },
        ],
      },
      makeUserMessage("u2", "追问2"),
    ];
    expect(maxPassageNumber(messages)).toBe(12);
  });

  test("slimHistoricalToolOutputs collapses old readPage outputs beyond recent 3 turns", () => {
    const messages: UIMessage[] = [];
    for (let i = 0; i < 4; i++) {
      messages.push(makeUserMessage(`u${i}`, `问题 ${i}`));
      messages.push({
        id: `a${i}`,
        role: "assistant",
        parts: [
          {
            type: "tool-readPage",
            toolCallId: `rp_${i}`,
            state: "output-available",
            input: { url: "/docs/opinion/opinion_0001" },
            output: { found: true, url: "/docs/opinion/opinion_0001", title: "测试篇", text: "正文".repeat(1000) },
          } as unknown as UIMessage["parts"][number],
        ],
      });
    }

    const slimmed = slimHistoricalToolOutputs(messages, 3);
    const oldestRead = slimmed[1]!.parts[0] as unknown as { output: { text: string } };
    const recentRead = slimmed[3]!.parts[0] as unknown as { output: { text: string } };
    expect(oldestRead.output.text).toContain("已折叠");
    expect(recentRead.output.text.length).toBe(2000);
  });
});
