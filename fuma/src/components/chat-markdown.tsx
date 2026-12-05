"use client";

import { createContext, memo, use, useMemo, useState, type ReactNode } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import Link from "fumadocs-core/link";
import { CodeBlock, Pre as CodePre } from "fumadocs-ui/components/codeblock";
import { DynamicCodeBlock } from "fumadocs-ui/components/dynamic-codeblock";
import defaultMdxComponents from "fumadocs-ui/mdx";
import { toJsxRuntime, type Components } from "hast-util-to-jsx-runtime";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { VFile } from "vfile";
import { sanitizeClientContext, type ClientContext } from "@/lib/agent/citations";
import type { AgentMessage } from "@/lib/agent/message";
import type { Passage } from "@/lib/agent/tools";

type MdastNode = {
  type: string;
  value?: string;
  children?: MdastNode[];
  data?: Record<string, unknown>;
};

const SKIP_PARENTS = new Set(["code", "inlineCode", "link", "linkReference", "definition"]);

function remarkCitations() {
  return (tree: MdastNode, file: VFile) => {
    const citations = file.data.citations as ReadonlyMap<number, Passage> | undefined;
    const currentPage = file.data.currentPage as ClientContext | undefined;
    const hasNumbers = Boolean(citations && citations.size > 0);
    const hasCurrentUrl = Boolean(currentPage?.location);
    if (!hasNumbers && !hasCurrentUrl) return;

    const visit = (node: MdastNode) => {
      if (!node.children || SKIP_PARENTS.has(node.type)) return;
      const next: MdastNode[] = [];
      let changed = false;

      for (const child of node.children) {
        if (child.type === "text" && child.value && child.value.includes("[")) {
          const text = child.value;
          const re = /\[(\d{1,3})\]|\[当前页面\]/g;
          let lastIndex = 0;
          let matchedHere = false;
          let m: RegExpExecArray | null;

          while ((m = re.exec(text)) !== null) {
            let citationNode: MdastNode | null = null;
            if (m[1]) {
              const n = Number(m[1]);
              if (citations?.has(n)) {
                citationNode = {
                  type: "citation",
                  data: {
                    hName: "cite-badge",
                    hProperties: { "data-n": String(n) },
                  },
                };
              }
            } else if (hasCurrentUrl) {
              citationNode = {
                type: "citation",
                data: {
                  hName: "cite-current",
                  hProperties: {},
                },
              };
            }
            if (!citationNode) continue;
            if (m.index > lastIndex) {
              next.push({ type: "text", value: text.slice(lastIndex, m.index) });
            }
            next.push(citationNode);
            lastIndex = m.index + m[0].length;
            matchedHere = true;
            changed = true;
          }

          if (matchedHere) {
            if (lastIndex < text.length) {
              next.push({ type: "text", value: text.slice(lastIndex) });
            }
            continue;
          }
        } else {
          visit(child);
        }
        next.push(child);
      }

      if (changed) node.children = next;
    };

    visit(tree);
  };
}

const processor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkCitations)
  .use(remarkRehype);

function addPartCitations(part: AgentMessage["parts"][number], target: Map<number, Passage>) {
  if (part.type === "tool-search" && part.state === "output-available") {
    for (const passage of part.output?.passages ?? []) {
      target.set(passage.n, passage);
    }
  } else if (part.type === "tool-readPage" && part.state === "output-available" && part.output?.passage) {
    target.set(part.output.passage.n, part.output.passage);
  }
}

export function collectCitations(parts: AgentMessage["parts"]): Map<number, Passage> {
  const map = new Map<number, Passage>();
  for (const part of parts) {
    addPartCitations(part, map);
  }
  return map;
}

/**
 * Builds per-message cumulative citation maps across all turns so follow-up answers
 * that cite `[n]` from earlier turns still render clickable superscript badges.
 */
export function collectCitationsPerMessage(
  messages: readonly AgentMessage[],
): Map<string, ReadonlyMap<number, Passage>> {
  const result = new Map<string, ReadonlyMap<number, Passage>>();
  const cumulative = new Map<number, Passage>();

  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      addPartCitations(part, cumulative);
    }
    result.set(message.id, new Map(cumulative));
  }
  return result;
}

/**
 * Tracks the active `/docs/...` page sent via `data-client` for each assistant
 * reply so any `[当前页面]` reference always resolves to an actual clickable URL.
 */
export function collectClientPagesPerMessage(
  messages: readonly AgentMessage[],
): Map<string, ClientContext> {
  const result = new Map<string, ClientContext>();
  let latest: ClientContext | undefined;

  for (const message of messages) {
    if (message.role === "user") {
      for (const part of message.parts) {
        if (part.type !== "data-client") continue;
        const sanitized = sanitizeClientContext(part.data);
        if (sanitized.location || sanitized.title) latest = sanitized;
      }
      continue;
    }
    if (message.role === "assistant" && latest) {
      result.set(message.id, latest);
    }
  }
  return result;
}

/** Splits Markdown into top-level blocks so streaming only re-parses the active trailing block. */
export function splitMarkdownBlocks(text: string): string[] {
  const blocks: string[] = [];
  let block = "";
  let fence: string | undefined;
  let blank = false;
  let inList = false;
  const listItem = /^(?:[-*+]|\d{1,9}[.)])\s/;

  for (const line of text.split("\n")) {
    if (fence) {
      block += `\n${line}`;
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = undefined;
      continue;
    }
    if (line.trim().length === 0) {
      blank = true;
      continue;
    }
    const indented = /^\s/.test(line);
    if (block.length === 0) block = line;
    else if (blank && !indented && !(inList && listItem.test(line))) {
      blocks.push(block);
      block = line;
    } else {
      block += blank ? `\n\n${line}` : `\n${line}`;
    }
    if (!indented) inList = listItem.test(line);
    blank = false;
    fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
  }

  if (block.length > 0) blocks.push(block);
  return blocks;
}

type CodeChildProps = {
  className?: string;
  children?: string;
};

function codeOf(children: ReactNode): CodeChildProps | undefined {
  if (!children || typeof children !== "object" || !("props" in children)) return undefined;
  const props = (children as { props?: CodeChildProps }).props;
  return typeof props?.children === "string" ? props : undefined;
}

function SettledPre({ children }: { children?: ReactNode }) {
  const code = codeOf(children);
  if (!code) return null;
  const lang = /language-(\S+)/.exec(code.className ?? "")?.[1] ?? "text";
  return <DynamicCodeBlock lang={lang === "mdx" ? "md" : lang} code={code.children!.trimEnd()} />;
}

function LivePre({ children }: { children?: ReactNode }) {
  const code = codeOf(children);
  if (!code) return null;
  return (
    <CodeBlock className="my-0">
      <CodePre>
        <code>{code.children!.trimEnd()}</code>
      </CodePre>
    </CodeBlock>
  );
}

const CitationsContext = createContext<{
  citations: ReadonlyMap<number, Passage>;
  currentPage?: ClientContext;
}>({ citations: new Map() });

const BADGE_CLASS =
  "not-prose ms-0.5 inline-flex h-[1.2em] min-w-[1.2em] -translate-y-[0.22em] items-center justify-center rounded-sm bg-fd-secondary px-1 align-baseline font-mono text-[10px] leading-none font-medium text-fd-muted-foreground no-underline ring-1 ring-fd-border/80 tabular-nums transition-colors hover:bg-fd-primary hover:text-fd-primary-foreground hover:ring-fd-primary";

export function CitationBadge({ n, passage }: { n: number; passage?: Passage }) {
  if (!passage) return <span>[{n}]</span>;
  const label = passage.heading ? `${passage.title} · ${passage.heading}` : passage.title;
  return (
    <Link
      href={passage.url}
      title={label}
      aria-label={`引用 ${n}：${label}`}
      className={BADGE_CLASS}
    >
      {n}
    </Link>
  );
}

// Stable module-level component identities prevent React from unmounting/remounting
// hovered badges on every streaming token update.
function CiteBadgeNode(props: Record<string, unknown>) {
  const { citations } = use(CitationsContext);
  const n = Number(props["data-n"]);
  return <CitationBadge n={n} passage={citations.get(n)} />;
}

function CiteCurrentNode() {
  const { currentPage } = use(CitationsContext);
  if (!currentPage?.location) return <span>[当前页面]</span>;
  const label = currentPage.title || currentPage.location;
  return (
    <Link
      href={currentPage.location}
      title={label}
      aria-label={`引用当前页面：${label}`}
      className={BADGE_CLASS}
    >
      当前页面
    </Link>
  );
}

const settledComponents = {
  ...defaultMdxComponents,
  pre: SettledPre,
  img: "img",
  "cite-badge": CiteBadgeNode,
  "cite-current": CiteCurrentNode,
} as unknown as Components;

const liveComponents = {
  ...defaultMdxComponents,
  pre: LivePre,
  img: "img",
  "cite-badge": CiteBadgeNode,
  "cite-current": CiteCurrentNode,
} as unknown as Components;

const MarkdownBlock = memo(function MarkdownBlock({
  text,
  live,
  citations,
  currentPage,
}: {
  text: string;
  live: boolean;
  citations: ReadonlyMap<number, Passage>;
  currentPage?: ClientContext;
}) {
  const [streamed] = useState(live);

  const rendered = useMemo(() => {
    const file = new VFile({ value: text });
    file.data.citations = citations;
    file.data.currentPage = currentPage;
    const hast = processor.runSync(processor.parse(file), file);

    return toJsxRuntime(hast, {
      Fragment,
      jsx,
      jsxs,
      components: streamed ? liveComponents : settledComponents,
    });
  }, [text, streamed, citations, currentPage]);

  return <>{rendered}</>;
});

export function ChatMarkdown({
  text,
  live,
  citations,
  currentPage,
}: {
  text: string;
  live: boolean;
  citations: ReadonlyMap<number, Passage>;
  currentPage?: ClientContext;
}) {
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text]);
  const ctx = useMemo(() => ({ citations, currentPage }), [citations, currentPage]);
  return (
    <CitationsContext value={ctx}>
      <div className="prose prose-sm prose-no-margin">
        {blocks.map((block, i) => (
          <MarkdownBlock
            key={i}
            text={block}
            live={live && i === blocks.length - 1}
            citations={citations}
            currentPage={currentPage}
          />
        ))}
      </div>
    </CitationsContext>
  );
}
