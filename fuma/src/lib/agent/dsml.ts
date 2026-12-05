import type { LanguageModelMiddleware } from "ai";

export type ParsedDsmlToolCall = {
  toolName: string;
  args: Record<string, unknown>;
};

const DSML_PREFIX_FULL = "<\uFF5CDSML\uFF5C";
const DSML_PREFIX_ASCII = "<|DSML|";
const DSML_PREFIX_RE = /<(?:\uFF5CDSML\uFF5C|\|DSML\|)/i;
const DSML_OPEN_CALLS_RE = /^<(?:\uFF5CDSML\uFF5C|\|DSML\|)\s*(?:function_)?calls\b/i;
const DSML_CLOSE_CALLS_RE = /<\/(?:\uFF5CDSML\uFF5C|\|DSML\|)\s*(?:function_)?calls\s*>/i;
const DSML_CLOSE_INVOKE_RE = /<\/(?:\uFF5CDSML\uFF5C|\|DSML\|)\s*invoke\s*>/i;
const DSML_INVOKE_RE =
  /<(?:\uFF5CDSML\uFF5C|\|DSML\|)\s*invoke\s+name="([^"]+)"\s*>([\s\S]*?)<\/(?:\uFF5CDSML\uFF5C|\|DSML\|)\s*invoke\s*>/gi;
const DSML_PARAM_RE =
  /<(?:\uFF5CDSML\uFF5C|\|DSML\|)\s*parameter\s+name="([^"]+)"(?:\s+string="(true|false)")?\s*>([\s\S]*?)<\/(?:\uFF5CDSML\uFF5C|\|DSML\|)\s*parameter\s*>/gi;

function parseParamValue(rawValue: string, stringAttr?: string): unknown {
  if (stringAttr === "true") return rawValue;
  const trimmed = rawValue.trim();
  if (stringAttr === "false" || /^[\[{]|^(?:true|false|null|-?\d+(?:\.\d+)?)$/.test(trimmed)) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return rawValue;
    }
  }
  return rawValue;
}

/**
 * Extracts all complete `<invoke>` calls from a leaked DeepSeek DSML block.
 */
export function parseDsmlToolCalls(dsmlText: string): ParsedDsmlToolCall[] {
  const calls: ParsedDsmlToolCall[] = [];
  DSML_INVOKE_RE.lastIndex = 0;
  let invokeMatch: RegExpExecArray | null;
  while ((invokeMatch = DSML_INVOKE_RE.exec(dsmlText)) !== null) {
    const toolName = invokeMatch[1]?.trim();
    const body = invokeMatch[2] ?? "";
    if (!toolName) continue;

    const args: Record<string, unknown> = {};
    DSML_PARAM_RE.lastIndex = 0;
    let paramMatch: RegExpExecArray | null;
    while ((paramMatch = DSML_PARAM_RE.exec(body)) !== null) {
      const paramName = paramMatch[1]?.trim();
      if (!paramName) continue;
      args[paramName] = parseParamValue(paramMatch[3] ?? "", paramMatch[2]);
    }
    calls.push({ toolName, args });
  }
  return calls;
}

/**
 * Strips complete or trailing truncated DSML blocks from text and returns
 * any complete tool calls found inside them.
 */
export function extractDsmlFromText(input: string): {
  cleanText: string;
  toolCalls: ParsedDsmlToolCall[];
} {
  let cursor = 0;
  let cleanText = "";
  const toolCalls: ParsedDsmlToolCall[] = [];

  while (cursor < input.length) {
    const rest = input.slice(cursor);
    const startRel = rest.search(DSML_PREFIX_RE);
    if (startRel < 0) {
      cleanText += rest;
      break;
    }

    cleanText += rest.slice(0, startRel);
    const dsmlSlice = rest.slice(startRel);
    const closeRe = DSML_OPEN_CALLS_RE.test(dsmlSlice) ? DSML_CLOSE_CALLS_RE : DSML_CLOSE_INVOKE_RE;
    const closeMatch = closeRe.exec(dsmlSlice);

    if (!closeMatch) {
      // Unclosed block at end of text: salvage any complete <invoke> tags and drop broken markup.
      toolCalls.push(...parseDsmlToolCalls(dsmlSlice));
      break;
    }

    const blockEnd = closeMatch.index + closeMatch[0].length;
    toolCalls.push(...parseDsmlToolCalls(dsmlSlice.slice(0, blockEnd)));
    cursor += startRel + blockEnd;
  }

  return { cleanText, toolCalls };
}

function getPotentialPrefixStart(buffer: string, prefix: string): number | undefined {
  const lowerBuf = buffer.toLowerCase();
  const lowerPrefix = prefix.toLowerCase();
  const idx = lowerBuf.indexOf(lowerPrefix);
  if (idx >= 0) return idx;

  for (let len = Math.min(buffer.length, lowerPrefix.length - 1); len > 0; len--) {
    if (lowerBuf.endsWith(lowerPrefix.slice(0, len))) {
      return buffer.length - len;
    }
  }
  return undefined;
}

function findNextDsmlBoundary(buffer: string): { index: number; complete: boolean } | undefined {
  const fullIdx = getPotentialPrefixStart(buffer, DSML_PREFIX_FULL);
  const asciiIdx = getPotentialPrefixStart(buffer, DSML_PREFIX_ASCII);
  let index: number | undefined;
  if (fullIdx !== undefined && asciiIdx !== undefined) {
    index = Math.min(fullIdx, asciiIdx);
  } else {
    index = fullIdx ?? asciiIdx;
  }
  if (index === undefined) return undefined;
  const tail = buffer.slice(index);
  const complete = tail.length >= DSML_PREFIX_ASCII.length && DSML_PREFIX_RE.test(tail);
  return { index, complete };
}

function createDsmlToolCallId() {
  return `dsml_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/**
 * Recovers raw DeepSeek DSML tool-call markup leaked as text by OpenAI-compatible
 * gateways into native AI SDK `tool-call` stream/generate parts.
 */
export function dsmlToolCallMiddleware(): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",

    wrapGenerate: async ({ doGenerate, params }) => {
      const result = await doGenerate();
      const allowTools = params.toolChoice?.type !== "none";
      const content: typeof result.content = [];
      let recovered = false;

      for (const part of result.content) {
        if (part.type !== "text" || !DSML_PREFIX_RE.test(part.text)) {
          content.push(part);
          continue;
        }
        const { cleanText, toolCalls } = extractDsmlFromText(part.text);
        if (cleanText.trim()) {
          content.push({ type: "text", text: cleanText });
        }
        if (allowTools) {
          for (const call of toolCalls) {
            recovered = true;
            content.push({
              type: "tool-call",
              toolCallId: createDsmlToolCallId(),
              toolName: call.toolName,
              input: JSON.stringify(call.args),
            });
          }
        }
      }

      if (recovered && result.finishReason.unified === "stop") {
        return {
          ...result,
          content,
          finishReason: { ...result.finishReason, unified: "tool-calls" },
        };
      }
      return { ...result, content };
    },

    wrapStream: async ({ doStream, params }) => {
      const { stream, ...rest } = await doStream();
      const allowTools = params.toolChoice?.type !== "none";
      type StreamChunk = typeof stream extends ReadableStream<infer T> ? T : never;

      const delayedTextStarts = new Map<string, StreamChunk>();
      const startedTextIds = new Set<string>();
      const buffers = new Map<string, string>();
      let recoveredCount = 0;

      const emitText = (
        controller: TransformStreamDefaultController<StreamChunk>,
        id: string,
        text: string,
      ) => {
        if (!text) return;
        if (!startedTextIds.has(id)) {
          const startChunk = delayedTextStarts.get(id);
          delayedTextStarts.delete(id);
          controller.enqueue(startChunk ?? ({ type: "text-start", id } as StreamChunk));
          startedTextIds.add(id);
        }
        controller.enqueue({ type: "text-delta", id, delta: text } as StreamChunk);
      };

      const emitRecoveredCalls = (
        controller: TransformStreamDefaultController<StreamChunk>,
        calls: ParsedDsmlToolCall[],
      ) => {
        if (!allowTools) return;
        for (const call of calls) {
          recoveredCount += 1;
          controller.enqueue({
            type: "tool-call",
            toolCallId: createDsmlToolCallId(),
            toolName: call.toolName,
            input: JSON.stringify(call.args),
          } as StreamChunk);
        }
      };

      return {
        ...rest,
        stream: stream.pipeThrough(
          new TransformStream<StreamChunk, StreamChunk>({
            transform: (chunk, controller) => {
              if (chunk.type === "text-start") {
                delayedTextStarts.set(chunk.id, chunk);
                buffers.set(chunk.id, "");
                return;
              }

              if (chunk.type === "text-delta") {
                let buf = (buffers.get(chunk.id) ?? "") + chunk.delta;

                while (buf.length > 0) {
                  const boundary = findNextDsmlBoundary(buf);
                  if (!boundary) {
                    emitText(controller, chunk.id, buf);
                    buf = "";
                    break;
                  }

                  if (boundary.index > 0) {
                    emitText(controller, chunk.id, buf.slice(0, boundary.index));
                    buf = buf.slice(boundary.index);
                  }

                  if (!boundary.complete) {
                    // Partial `<｜DSML｜` prefix at tail; wait for more deltas.
                    break;
                  }

                  const closeRe = DSML_OPEN_CALLS_RE.test(buf) ? DSML_CLOSE_CALLS_RE : DSML_CLOSE_INVOKE_RE;
                  const closeMatch = closeRe.exec(buf);
                  if (!closeMatch) {
                    // Inside an open DSML block; buffer until closing tag arrives.
                    break;
                  }

                  const blockEnd = closeMatch.index + closeMatch[0].length;
                  const block = buf.slice(0, blockEnd);
                  emitRecoveredCalls(controller, parseDsmlToolCalls(block));
                  buf = buf.slice(blockEnd);
                }

                buffers.set(chunk.id, buf);
                return;
              }

              if (chunk.type === "text-end") {
                const remaining = buffers.get(chunk.id) ?? "";
                buffers.delete(chunk.id);
                if (remaining) {
                  const { cleanText, toolCalls } = extractDsmlFromText(remaining);
                  emitText(controller, chunk.id, cleanText);
                  emitRecoveredCalls(controller, toolCalls);
                }
                if (startedTextIds.has(chunk.id)) {
                  controller.enqueue(chunk);
                } else {
                  delayedTextStarts.delete(chunk.id);
                }
                return;
              }

              if (chunk.type === "finish") {
                for (const [textId, remaining] of buffers.entries()) {
                  buffers.delete(textId);
                  if (remaining) {
                    const { cleanText, toolCalls } = extractDsmlFromText(remaining);
                    emitText(controller, textId, cleanText);
                    emitRecoveredCalls(controller, toolCalls);
                  }
                  if (startedTextIds.has(textId)) {
                    controller.enqueue({ type: "text-end", id: textId } as StreamChunk);
                    startedTextIds.delete(textId);
                  } else {
                    delayedTextStarts.delete(textId);
                  }
                }
                if (recoveredCount > 0 && chunk.finishReason.unified === "stop") {
                  controller.enqueue({
                    ...chunk,
                    finishReason: { ...chunk.finishReason, unified: "tool-calls" },
                  } as StreamChunk);
                  return;
                }
                controller.enqueue(chunk);
                return;
              }

              controller.enqueue(chunk);
            },
          }),
        ),
      };
    },
  };
}
