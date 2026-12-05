import { streamText, tool, wrapLanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { dsmlToolCallMiddleware, extractDsmlFromText, parseDsmlToolCalls } from "@/lib/agent/dsml";

const REAL_LEAK =
  '<｜DSML｜ calls> <｜DSML｜ invoke name="search"> ' +
  '<｜DSML｜ parameter name="query" string="true">煤制油 罐体 食用油 运输 混装 曝光</｜DSML｜ parameter> ' +
  '<｜DSML｜ parameter name="queries" string="false">["食用油 运输 专车 清洗 监管 缺失", "食品安全 追溯 透明 消费者"]</｜DSML｜ parameter> ' +
  '<｜DSML｜ parameter name="limit" string="false">15</｜DSML｜ parameter> ' +
  "</｜DSML｜ invoke> </｜DSML｜ calls>";

const REAL_DOUBLE_BAR_LEAK =
  '<｜｜DSML｜｜ calls> <｜｜DSML｜｜ invoke name="readPage"> ' +
  '<｜｜DSML｜｜ parameter name="url" string="true">/docs/btnews/0501_0600/btnews_0541</｜｜DSML｜｜ parameter> ' +
  '<｜｜DSML｜｜ parameter name="offset" string="false">25000</｜｜DSML｜｜ parameter> ' +
  '</｜｜DSML｜｜ invoke> <｜｜DSML｜｜ invoke name="readPage"> ' +
  '<｜｜DSML｜｜ parameter name="url" string="true">/docs/btnews/0501_0600/btnews_0541</｜｜DSML｜｜ parameter> ' +
  '<｜｜DSML｜｜ parameter name="offset" string="false">31000</｜｜DSML｜｜ parameter> ' +
  '</｜｜DSML｜｜ invoke> </｜｜DSML｜ calls>';

describe("parseDsmlToolCalls & extractDsmlFromText", () => {
  test("parses fullwidth spaced DSML tags with string=true and string=false types", () => {
    const calls = parseDsmlToolCalls(REAL_LEAK);
    expect(calls).toEqual([
      {
        toolName: "search",
        args: {
          query: "煤制油 罐体 食用油 运输 混装 曝光",
          queries: ["食用油 运输 专车 清洗 监管 缺失", "食品安全 追溯 透明 消费者"],
          limit: 15,
        },
      },
    ]);
  });

  test("parses double fullwidth bar <｜｜DSML｜｜> with multiple invokes and asymmetric closing tag", () => {
    const extracted = extractDsmlFromText(REAL_DOUBLE_BAR_LEAK);
    expect(extracted.cleanText.trim()).toBe("");
    expect(extracted.toolCalls).toEqual([
      { toolName: "readPage", args: { url: "/docs/btnews/0501_0600/btnews_0541", offset: 25000 } },
      { toolName: "readPage", args: { url: "/docs/btnews/0501_0600/btnews_0541", offset: 31000 } },
    ]);
  });

  test("handles ASCII <|DSML|function_calls> and keeps surrounding clean text", () => {
    const raw =
      "先检索一下：\n<|DSML|function_calls><|DSML|invoke name=\"readPage\">" +
      '<|DSML|parameter name="url" string="true">/docs/opinion/opinion_26_11_03</|DSML|parameter>' +
      "</|DSML|invoke></|DSML|function_calls>\n完";
    const res = extractDsmlFromText(raw);
    expect(res.cleanText).toBe("先检索一下：\n\n完");
    expect(res.toolCalls).toEqual([
      { toolName: "readPage", args: { url: "/docs/opinion/opinion_26_11_03" } },
    ]);
  });

  test("strips truncated unclosed DSML tail", () => {
    const res = extractDsmlFromText('正常正文<｜DSML｜ calls><｜DSML｜ invoke name="search">');
    expect(res.cleanText).toBe("正常正文");
    expect(res.toolCalls).toEqual([]);
  });
});

describe("dsmlToolCallMiddleware", () => {
  test("recovers chunk-split DSML into real tool execution during multi-step streamText", async () => {
    let step = 0;
    const searchedQueries: string[] = [];

    const mockBase = new MockLanguageModelV3({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          // Split the leaked DSML right across delimiter boundaries to test lookahead buffering.
          const parts = [
            REAL_LEAK.slice(0, 3),
            REAL_LEAK.slice(3, 18),
            REAL_LEAK.slice(18, 95),
            REAL_LEAK.slice(95),
          ];
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "text-start", id: "txt-0" });
                for (const delta of parts) {
                  controller.enqueue({ type: "text-delta", id: "txt-0", delta });
                }
                controller.enqueue({ type: "text-end", id: "txt-0" });
                controller.enqueue({
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: {
                    inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
                    outputTokens: { total: 20, text: 20, reasoning: undefined },
                  },
                });
                controller.close();
              },
            }),
          };
        }

        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "text-start", id: "txt-1" });
              controller.enqueue({ type: "text-delta", id: "txt-1", delta: "已基于检索结果完成总结[1]。" });
              controller.enqueue({ type: "text-end", id: "txt-1" });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
                  outputTokens: { total: 10, text: 10, reasoning: undefined },
                },
              });
              controller.close();
            },
          }),
        };
      },
    });

    const wrapped = wrapLanguageModel({
      model: mockBase,
      middleware: dsmlToolCallMiddleware(),
    });

    const result = streamText({
      model: wrapped,
      prompt: "查一下煤制油混装",
      tools: {
        search: tool({
          inputSchema: z.object({
            query: z.string(),
            queries: z.array(z.string()).optional(),
            limit: z.number().optional(),
          }),
          execute: async ({ query, queries, limit }) => {
            searchedQueries.push(`${query}|${queries?.length ?? 0}|${limit}`);
            return { text: "[1] 睡前消息 混装油事件" };
          },
        }),
      },
      stopWhen: ({ steps }) => steps.length >= 4,
    });

    const textDeltas: string[] = [];
    for await (const chunk of result.fullStream) {
      if (chunk.type === "text-delta") textDeltas.push(chunk.text);
    }
    const outputText = textDeltas.join("");

    expect(step).toBe(2);
    expect(searchedQueries).toEqual(["煤制油 罐体 食用油 运输 混装 曝光|2|15"]);
    expect(outputText).toBe("已基于检索结果完成总结[1]。");
    expect(outputText).not.toContain("DSML");
  });

  test("recovers split double-bar DSML readPage calls and avoids blank answer when toolChoice is none", async () => {
    const readOffsets: number[] = [];
    let step = 0;

    const mockBase = new MockLanguageModelV3({
      doStream: async ({ toolChoice }) => {
        step += 1;
        if (step === 1 && toolChoice?.type !== "none") {
          // Split right inside `<｜｜DSML｜` + `｜ calls>`
          const chunks = [
            REAL_DOUBLE_BAR_LEAK.slice(0, 8),
            REAL_DOUBLE_BAR_LEAK.slice(8, 20),
            REAL_DOUBLE_BAR_LEAK.slice(20),
          ];
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "text-start", id: "txt-0" });
                for (const delta of chunks) {
                  controller.enqueue({ type: "text-delta", id: "txt-0", delta });
                }
                controller.enqueue({ type: "text-end", id: "txt-0" });
                controller.enqueue({
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: {
                    inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
                    outputTokens: { total: 20, text: 20, reasoning: undefined },
                  },
                });
                controller.close();
              },
            }),
          };
        }

        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "text-start", id: "txt-1" });
              controller.enqueue({ type: "text-delta", id: "txt-1", delta: REAL_DOUBLE_BAR_LEAK });
              controller.enqueue({ type: "text-end", id: "txt-1" });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
                  outputTokens: { total: 10, text: 10, reasoning: undefined },
                },
              });
              controller.close();
            },
          }),
        };
      },
    });

    const wrapped = wrapLanguageModel({
      model: mockBase,
      middleware: dsmlToolCallMiddleware(),
    });

    const result = streamText({
      model: wrapped,
      prompt: "继续读",
      tools: {
        readPage: tool({
          inputSchema: z.object({
            url: z.string(),
            offset: z.number().optional(),
          }),
          execute: async ({ offset }) => {
            readOffsets.push(offset ?? 0);
            return { text: "chunk content" };
          },
        }),
      },
      prepareStep: ({ stepNumber }) => (stepNumber >= 1 ? { activeTools: [], toolChoice: "none" } : {}),
      stopWhen: ({ steps }) => steps.length >= 2,
    });

    const outputTextParts: string[] = [];
    for await (const chunk of result.fullStream) {
      if (chunk.type === "text-delta") outputTextParts.push(chunk.text);
    }
    const finalOutput = outputTextParts.join("");
    expect(readOffsets).toEqual([25000, 31000]);
    expect(finalOutput).not.toContain("DSML");
    expect(finalOutput.length).toBeGreaterThan(0);
  });
});
