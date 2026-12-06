"use client";

import { createContext, use, useEffect, useRef, useState, type ReactNode } from "react";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { AIChatHeader, AIChatInput, AIChatProvider, AIChatSearch } from "@fumadocs/ai-chat";
import Link from "fumadocs-core/link";
import { ChevronRightIcon, FileTextIcon, ListFilterIcon, Loader2Icon } from "lucide-react";
import type { AgentMessage, DateRangeInput } from "@/lib/agent/message";
import { CustomChatMessages } from "@/components/chat-messages";

/**
 * UI strings for the ask panel. The library defaults are English; the site is
 * Chinese, so the panel is translated at the provider, not per component.
 * Keys include the context the library passes to `useTranslations`.
 */
export const aiChatTranslations: Record<string, string> = {
  "Ask AI(AI chat)": "Ask AI",
  "New chat(AI chat)": "新对话",
  "Close(AI chat)": "关闭",
  "What do you want to know?(AI chat)": "想问点什么？",
  "Answers come from the docs, AI can make mistakes.(AI chat)": "答案来自文稿语料，模型可能出错。",
  "Summarize this page(AI chat)": "总结这一页",
  "How do I get started?(AI chat)": "怎么开始使用？",
  "What can I customize?(AI chat)": "有哪些可以定制？",
  "Message(AI chat)(aria-label)": "消息",
  "Ask a follow-up(AI chat)": "继续追问",
  "Ask a question(AI chat)": "输入问题",
  "Stop(AI chat)(aria-label)": "停止",
  "Send(AI chat)(aria-label)": "发送",
  "Sources(AI chat)(aria-label)": "来源",
  "Searching(AI chat)": "检索中",
  "Search stopped(AI chat)": "检索已停止",
  "Search failed(AI chat)": "检索失败",
  "Searched(AI chat)": "已检索",
  "1 result(AI chat)": "1 条结果",
  "{count} results(AI chat)": "{count} 条结果",
  "Scroll to latest(AI chat)(aria-label)": "跳到最新",
  "Retry(AI chat)": "重试",
  "Thinking(AI chat)": "思考中",
  "Something went wrong.(AI chat)": "请求失败。",
  "Try again(AI chat)": "再试一次",
  "Copied(AI chat)": "已复制",
  "Copy(AI chat)": "复制",
  "Ask AI(AI chat button)": "Ask AI",
};

const DEV_CHAT_STORAGE_KEY = "mdark:dev-ai-chat:v1";

function createConversationId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function loadDevMessages(): AgentMessage[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.sessionStorage.getItem(DEV_CHAT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as AgentMessage[]) : [];
  } catch {
    return [];
  }
}

export function saveDevMessages(messages: AgentMessage[]): void {
  if (typeof window === "undefined") return;
  try {
    if (messages.length === 0) {
      window.sessionStorage.removeItem(DEV_CHAT_STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(DEV_CHAT_STORAGE_KEY, JSON.stringify(messages));
    }
  } catch {
    // Ignore storage quota / privacy mode failures in dev cache.
  }
}

const LocalChatContext = createContext<ReturnType<typeof useChat<AgentMessage>> | null>(null);

export function AIChat({ children }: { children: ReactNode }) {
  const conversationIdRef = useRef<string | null>(null);
  const hasConversationMessagesRef = useRef(false);
  if (!conversationIdRef.current) {
    conversationIdRef.current = createConversationId();
  }

  const chat = useChat<AgentMessage>({
    id: "ask",
    throttle: 50,
    transport: new DefaultChatTransport({
      api: "/api/chat",
      body: () => ({ conversationId: conversationIdRef.current }),
    }),
  });

  useEffect(() => {
    if (chat.messages.length > 0) {
      hasConversationMessagesRef.current = true;
      return;
    }
    if (hasConversationMessagesRef.current) {
      hasConversationMessagesRef.current = false;
      conversationIdRef.current = createConversationId();
    }
  }, [chat.messages.length]);

  const devLoadedRef = useRef(false);
  const devPendingRestoreRef = useRef(false);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const saved = loadDevMessages();
    if (saved.length > 0) {
      devPendingRestoreRef.current = true;
      chat.setMessages(saved);
    }
    devLoadedRef.current = true;
  }, [chat.setMessages]);

  useEffect(() => {
    if (!import.meta.env.DEV || !devLoadedRef.current) return;
    if (devPendingRestoreRef.current) {
      if (chat.messages.length === 0) return;
      devPendingRestoreRef.current = false;
    }
    if (chat.status === "streaming" || chat.status === "submitted") return;
    saveDevMessages(chat.messages);
  }, [chat.messages, chat.status]);

  return (
    <LocalChatContext value={chat}>
      <AIChatProvider chat={chat} renderPart={renderPart} description="基于文稿语料检索作答。">
        {children}
      </AIChatProvider>
    </LocalChatContext>
  );
}

export function AIChatPanel() {
  const chat = use(LocalChatContext);
  if (!chat) return null;

  const sendMessage = (text: string) => {
    void chat.sendMessage({
      role: "user",
      parts: [
        {
          type: "data-client",
          data: {
            location: window.location.href,
            title: document.title,
          },
        },
        { type: "text", text },
      ],
    });
  };

  return (
    <div className="flex size-full flex-col">
      <AIChatHeader />
      <CustomChatMessages
        className="flex-1"
        messages={chat.messages}
        status={chat.status}
        error={chat.error}
        onSend={sendMessage}
        onRetry={() => void chat.regenerate()}
        renderPart={renderPart}
      />
      <AIChatInput className="mx-3 mb-3" />
    </div>
  );
}

function formatFilterSummary(channel?: string, dateRange?: DateRangeInput, query?: string): string {
  const parts: string[] = [];
  if (channel) parts.push(channel);
  if (dateRange?.from || dateRange?.to) {
    parts.push(`${dateRange.from ?? "…"}~${dateRange.to ?? "…"}`);
  }
  if (query) parts.push(`“${query}”`);
  return parts.join(" · ");
}

function renderPart(part: AgentMessage["parts"][number], live: boolean) {
  if (part.type === "tool-search") {
    const queryText = [part.input?.query, ...(part.input?.queries ?? [])].filter(Boolean).join(" · ");
    const filterText = formatFilterSummary(part.input?.channel, part.input?.dateRange);
    const label = [queryText, filterText ? `[${filterText}]` : ""].filter(Boolean).join(" ");
    // The panel lists the passages of each tool call; the answer text carries
    // the [n] markers, so the numbers in the list match the citations.
    return (
      <AIChatSearch
        part={{
          state: part.state,
          input: label ? { query: label } : part.input,
          output: part.output?.passages.map((passage) => ({
            doc: { url: passage.url, title: `[${passage.n}] ${passage.title}` },
          })),
        }}
        live={live}
      />
    );
  }

  if (part.type === "tool-readPage") {
    return <ReadPagePart part={part} live={live} />;
  }

  if (part.type === "tool-listRecent") {
    return <ListRecentPart part={part} live={live} />;
  }

  return null;
}

type ReadPagePartProps = {
  part: Extract<AgentMessage["parts"][number], { type: "tool-readPage" }>;
  live: boolean;
};

function ReadPagePart({ part, live }: ReadPagePartProps) {
  const done = part.state === "output-available";
  const running = live && !part.state.startsWith("output-");
  const failed = part.state === "output-error" || (done && !part.output?.found);
  const title = part.output?.title ?? part.input?.url;
  const heading = part.output?.heading ?? part.input?.heading;
  const href = part.output?.url ?? part.input?.url;

  return (
    <div className="-ms-1 flex max-w-full items-center gap-2 rounded-md py-0.5 ps-1 pe-1.5 text-sm text-fd-muted-foreground">
      <span className="flex w-4 shrink-0 justify-center [&_svg]:size-3.5">
        {running ? <Loader2Icon className="animate-spin" /> : <FileTextIcon />}
      </span>
      <span className={`shrink-0 ${running ? "motion-safe:animate-pulse" : ""} ${failed ? "text-fd-error" : ""}`}>
        {running ? "读取中" : failed ? "读取失败" : done ? "已读取" : "读取已停止"}
      </span>
      {title && (
        done && part.output?.found && href?.startsWith("/docs/") ? (
          <Link
            href={href}
            className="truncate text-fd-muted-foreground/85 transition-colors hover:text-fd-accent-foreground"
          >
            {title}
            {heading ? ` › ${heading}` : ""}
          </Link>
        ) : (
          <span className="truncate text-fd-muted-foreground/75">
            {title}
            {heading ? ` › ${heading}` : ""}
          </span>
        )
      )}
      {done && part.output?.found && part.output.truncated && part.output.totalLength ? (
        <span className="shrink-0 text-xs text-fd-muted-foreground/70 tabular-nums">
          片段 {part.output.offset ?? 0}–{Math.min(part.output.totalLength, (part.output.offset ?? 0) + (part.output.chunkLength ?? 15000))}/{part.output.totalLength}
        </span>
      ) : null}
    </div>
  );
}

type ListRecentPartProps = {
  part: Extract<AgentMessage["parts"][number], { type: "tool-listRecent" }>;
  live: boolean;
};

function ListRecentPart({ part, live }: ListRecentPartProps) {
  const [expanded, setExpanded] = useState(false);
  const done = part.state === "output-available";
  const running = live && !part.state.startsWith("output-");
  const failed = part.state === "output-error";
  const pages = done ? (part.output?.pages ?? []) : [];
  const filterSummary = formatFilterSummary(
    part.input?.channel,
    part.input?.dateRange,
    part.input?.query,
  );

  return (
    <div>
      <button
        type="button"
        disabled={pages.length === 0}
        onClick={() => setExpanded((prev) => !prev)}
        className="group/trigger -ms-1 flex max-w-full items-center gap-2 rounded-md py-0.5 ps-1 pe-1.5 text-start text-sm text-fd-muted-foreground transition-colors disabled:pointer-events-none hover:text-fd-accent-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-fd-ring"
      >
        <span className="flex w-4 shrink-0 justify-center [&_svg]:size-3.5">
          {running ? <Loader2Icon className="animate-spin" /> : <ListFilterIcon />}
        </span>
        <span className={`shrink-0 ${running ? "motion-safe:animate-pulse" : ""} ${failed ? "text-fd-error" : ""}`}>
          {running ? "浏览目录中" : failed ? "目录获取失败" : done ? "已列出目录" : "目录浏览已停止"}
        </span>
        {filterSummary && (
          <span className="truncate text-fd-muted-foreground/75">{filterSummary}</span>
        )}
        {done && (
          <span className="shrink-0 text-xs text-fd-muted-foreground/75 tabular-nums">
            {pages.length} 篇
          </span>
        )}
        {pages.length > 0 && (
          <ChevronRightIcon
            className={`size-3.5 shrink-0 opacity-50 transition-transform duration-200 ${expanded ? "rotate-90" : ""}`}
          />
        )}
      </button>
      {expanded && pages.length > 0 && (
        <div className="ms-[7.5px] mt-1.5 flex flex-col gap-1 border-s ps-4 pb-1 text-xs text-fd-muted-foreground">
          {pages.map((page) => (
            <Link
              key={page.url}
              href={page.url}
              className="flex items-center justify-between gap-2 truncate transition-colors hover:text-fd-accent-foreground"
            >
              <span className="truncate">{page.title}</span>
              <span className="shrink-0 text-[11px] text-fd-muted-foreground/70 tabular-nums">
                {page.publishedAt ?? page.channelName}
              </span>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
