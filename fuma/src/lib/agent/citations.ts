import type { UIMessageChunk } from "ai";
import type { Passage } from "./tools";

export function encodeMarkdownUrl(url: string): string {
  return encodeURI(url).replace(/\(/g, "%28").replace(/\)/g, "%29");
}

/**
 * Stateful streaming rewriter that turns `[n]` citation markers emitted by the
 * model into clickable Markdown links `[[n]](url)` while skipping fenced/inline
 * code and already-linked `[n](...)` spans.
 */
export class CitationLinkifier {
  private pending = "";
  private inFence: string | null = null;
  private atLineStart = true;
  private inInlineCode = false;

  constructor(private readonly getPassages: () => readonly Passage[]) {}

  push(chunk: string): string {
    if (!chunk) return "";
    return this.drain(this.pending + chunk, false);
  }

  flush(): string {
    if (!this.pending) return "";
    return this.drain(this.pending, true);
  }

  private drain(text: string, eof: boolean): string {
    const passages = this.getPassages();
    const byNumber = new Map<number, Passage>(passages.map((p) => [p.n, p]));
    let out = "";
    let i = 0;

    while (i < text.length) {
      if (this.atLineStart && !this.inInlineCode) {
        const rest = text.slice(i);
        const nl = rest.indexOf("\n");
        if (!eof && nl === -1 && /^ {0,3}(?:`{1,3}|~{1,3})[^\n]*$/.test(rest)) {
          break;
        }
        const fenceMatch = rest.match(/^ {0,3}(`{3,}|~{3,})/);
        if (fenceMatch) {
          const marker = fenceMatch[1]!;
          if (!this.inFence) {
            this.inFence = marker[0]!;
          } else if (this.inFence === marker[0] && new RegExp(`^ {0,3}${marker[0]}{3,}\\s*(?:\\n|$)`).test(rest)) {
            this.inFence = null;
          }
          const lineEnd = nl === -1 ? text.length : i + nl + 1;
          out += text.slice(i, lineEnd);
          this.atLineStart = nl !== -1;
          i = lineEnd;
          continue;
        }
      }

      const ch = text[i]!;
      if (this.inFence) {
        out += ch;
        this.atLineStart = ch === "\n";
        i++;
        continue;
      }

      if (ch === "`") {
        this.inInlineCode = !this.inInlineCode;
        out += ch;
        this.atLineStart = false;
        i++;
        continue;
      }

      if (!this.inInlineCode && ch === "[") {
        const rest = text.slice(i);
        // Hold incomplete `[`, `[1`, or `[1]` at chunk boundary until the next character arrives.
        if (!eof && /^\[(?:\d{0,3}\]?)?$/.test(rest)) {
          break;
        }
        const match = rest.match(/^\[(\d{1,3})\]/);
        if (match) {
          const n = Number(match[1]);
          const passage = byNumber.get(n);
          const prevChar = out.at(-1) ?? "";
          const nextChar = rest[match[0].length] ?? "";
          const alreadyLinked = prevChar === "[" || prevChar === "!" || nextChar === "(" || nextChar === ":";
          if (passage && !alreadyLinked) {
            out += `[[${n}]](${encodeMarkdownUrl(passage.url)})`;
            this.atLineStart = false;
            i += match[0].length;
            continue;
          }
        }
      }

      out += ch;
      this.atLineStart = ch === "\n";
      i++;
    }

    this.pending = text.slice(i);
    return out;
  }
}

/**
 * Wraps a UIMessage chunk stream to linkify `[n]` citations inline in real time.
 */
export function createCitationLinkTransform(
  getPassages: () => readonly Passage[],
): TransformStream<UIMessageChunk, UIMessageChunk> {
  const linkifier = new CitationLinkifier(getPassages);
  let activeTextId: string | null = null;

  return new TransformStream<UIMessageChunk, UIMessageChunk>({
    transform(chunk, controller) {
      if (chunk.type === "text-start") {
        activeTextId = chunk.id;
        controller.enqueue(chunk);
        return;
      }
      if (chunk.type === "text-delta") {
        activeTextId = chunk.id;
        const rewritten = linkifier.push(chunk.delta);
        if (rewritten) {
          controller.enqueue({ ...chunk, delta: rewritten });
        }
        return;
      }
      if (chunk.type === "text-end") {
        const rest = linkifier.flush();
        if (rest && activeTextId === chunk.id) {
          controller.enqueue({ type: "text-delta", id: chunk.id, delta: rest });
        }
        activeTextId = null;
        controller.enqueue(chunk);
        return;
      }
      controller.enqueue(chunk);
    },
    flush(controller) {
      const rest = linkifier.flush();
      if (rest && activeTextId) {
        controller.enqueue({ type: "text-delta", id: activeTextId, delta: rest });
      }
    },
  });
}
