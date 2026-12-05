import type { UIMessageChunk } from "ai";
import type { Passage } from "./tools";

/** The page the chat panel was opened from, sent as a `data-client` part. */
export type ClientContext = { location?: string; title?: string };

/**
 * Normalizes untrusted client page metadata into a safe relative `/docs/...`
 * pathname and bounded title so both server prompt injection and client fallback
 * links share identical validation.
 */
export function sanitizeClientContext(raw: unknown): ClientContext {
  const input = (raw && typeof raw === "object" ? raw : {}) as Partial<ClientContext>;
  const title =
    typeof input.title === "string"
      ? input.title
          .replace(/[\r\n[\]`]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 80)
      : "";
  const rawLocation = typeof input.location === "string" ? input.location.trim() : "";
  let path = rawLocation;
  if (/^https?:\/\//i.test(rawLocation)) {
    try {
      path = new URL(rawLocation).pathname;
    } catch {
      path = "";
    }
  }
  const location =
    path.startsWith("/docs/") && !/[\s\r\n[\]`<>]/.test(path)
      ? path.slice(0, 200)
      : undefined;
  return { title, location };
}

export function encodeMarkdownUrl(url: string): string {
  return encodeURI(url).replace(/\(/g, "%28").replace(/\)/g, "%29");
}

const CITATION_LINK_PREFIX_RE = /^\[?\[(\d{1,3})\]\]?\(((?:\/docs\/|https?:\/\/)[^)\s]+)\)/;
const PARTIAL_CITATION_LINK_RE = /^\[?\[(?:\d{0,3}\]?(?:\](?:\([^)\n]*)?)?)?$/;

/**
 * Streaming normalizer that keeps `[n]` citations clean in message text by
 * stripping any accidental `[n](/docs/...)` or `[[n]](/docs/...)` wrapper
 * emitted by the model for a known passage number, while leaving code spans
 * and named title links `[Title](/docs/...)` intact.
 */
export class CitationSanitizer {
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
    const known = new Set<number>(this.getPassages().map((p) => p.n));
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
        if (!eof && PARTIAL_CITATION_LINK_RE.test(rest)) {
          break;
        }
        const prevChar = out.at(-1) ?? "";
        const match = rest.match(CITATION_LINK_PREFIX_RE);
        if (match && prevChar !== "!") {
          const n = Number(match[1]);
          if (known.has(n)) {
            out += `[${n}]`;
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
 * Wraps a UIMessage chunk stream to keep `[n]` citation markers free of
 * redundant inline Markdown URL wrappers; the client renders `[n]` using the
 * structured `tool-search` passage metadata.
 */
export function createCitationLinkTransform(
  getPassages: () => readonly Passage[],
): TransformStream<UIMessageChunk, UIMessageChunk> {
  const sanitizer = new CitationSanitizer(getPassages);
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
        const cleaned = sanitizer.push(chunk.delta);
        if (cleaned) {
          controller.enqueue({ ...chunk, delta: cleaned });
        }
        return;
      }
      if (chunk.type === "text-end") {
        const rest = sanitizer.flush();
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
      const rest = sanitizer.flush();
      if (rest && activeTextId) {
        controller.enqueue({ type: "text-delta", id: activeTextId, delta: rest });
      }
    },
  });
}
