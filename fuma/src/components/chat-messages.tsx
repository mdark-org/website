"use client";

import {
  Fragment,
  createContext,
  memo,
  use,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { buttonVariants } from "fumadocs-ui/components/ui/button";
import { useCopyButton } from "fumadocs-ui/utils/use-copy-button";
import { ArrowDownIcon, CheckIcon, CopyIcon, RefreshCwIcon } from "lucide-react";
import type { ClientContext } from "@/lib/agent/citations";
import type { AgentMessage } from "@/lib/agent/message";
import {
  ChatMarkdown,
  collectCitationsPerMessage,
  collectClientPagesPerMessage,
} from "@/components/chat-markdown";
import type { Passage } from "@/lib/agent/tools";

type ScrollState = {
  follow: boolean;
  ready: boolean;
  lastTop: number;
  set?: number;
  frame?: number;
};

const ConversationContext = createContext<{ pin: () => void } | null>(null);

function endOf(scroller: HTMLElement) {
  return scroller.scrollHeight - scroller.clientHeight;
}

function isAtEnd(scroller: HTMLElement, state: ScrollState) {
  return state.frame !== undefined || endOf(scroller) - scroller.scrollTop < 8;
}

function jump(scroller: HTMLElement, state: ScrollState, top: number) {
  scroller.scrollTop = top;
  state.set = scroller.scrollTop;
}

function stopGlide(state: ScrollState) {
  if (state.frame !== undefined) cancelAnimationFrame(state.frame);
  state.frame = undefined;
}

function glide(scroller: HTMLElement, state: ScrollState) {
  stopGlide(state);
  const from = scroller.scrollTop;
  const distance = Math.abs(endOf(scroller) - from);
  const reducedMotion = typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (distance < 2 || reducedMotion) {
    jump(scroller, state, endOf(scroller));
    return;
  }
  const duration = Math.min(640, Math.max(320, distance / 2));
  let start: number | undefined;
  const step = (now: number) => {
    start ??= now;
    const progress = Math.min(1, (now - start) / duration);
    jump(scroller, state, from + (endOf(scroller) - from) * (1 - (1 - progress) ** 5));
    state.frame = progress < 1 ? requestAnimationFrame(step) : undefined;
  };
  state.frame = requestAnimationFrame(step);
}

function Conversation({ className, children }: { className?: string; children: ReactNode }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scroll = useRef<ScrollState>({ follow: true, ready: false, lastTop: 0 });
  const [atEnd, setAtEnd] = useState(true);
  const [context] = useState(() => ({
    pin() {
      const scroller = scrollRef.current;
      if (!scroller || !scroll.current.ready) return;
      scroll.current.follow = true;
      glide(scroller, scroll.current);
    },
  }));

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const list = listRef.current;
    if (!scroller || !list) return;
    const state = scroll.current;
    state.ready = true;
    jump(scroller, state, endOf(scroller));

    const observer = new ResizeObserver(() => {
      if (state.follow) glide(scroller, state);
      setAtEnd(isAtEnd(scroller, state));
    });
    observer.observe(list);
    observer.observe(scroller);

    const onScroll = () => {
      const top = scroller.scrollTop;
      if (state.set === undefined || Math.abs(top - state.set) > 1) {
        stopGlide(state);
        if (top < state.lastTop - 1) state.follow = false;
        else if (isAtEnd(scroller, state)) state.follow = true;
      }
      state.lastTop = top;
      setAtEnd(isAtEnd(scroller, state));
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer.disconnect();
      stopGlide(state);
      scroller.removeEventListener("scroll", onScroll);
    };
  }, []);

  return (
    <div className={`relative min-h-0 ${className ?? ""}`}>
      <div
        ref={scrollRef}
        className="fd-scroll-container size-full overflow-y-auto overscroll-contain"
        style={{ maskImage: "linear-gradient(to bottom, transparent, white 1rem, white calc(100% - 1rem), transparent)" }}
      >
        <div ref={listRef} role="log" className="flex min-h-full flex-col gap-8 px-3 pt-2 pb-6">
          <ConversationContext value={context}>{children}</ConversationContext>
        </div>
      </div>
      <button
        type="button"
        aria-label="跳到最新"
        tabIndex={atEnd ? -1 : 0}
        data-hidden={atEnd}
        className="absolute bottom-3 left-1/2 flex size-8 -translate-x-1/2 items-center justify-center rounded-full border bg-fd-popover text-fd-muted-foreground shadow-lg transition-[opacity,translate,color] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] hover:text-fd-popover-foreground data-[hidden=true]:pointer-events-none data-[hidden=true]:translate-y-2 data-[hidden=true]:opacity-0 motion-reduce:transition-none"
        onClick={context.pin}
      >
        <ArrowDownIcon className="size-4" />
      </button>
    </div>
  );
}

function Turn({ children }: { children: ReactNode }) {
  const ctx = use(ConversationContext);
  useLayoutEffect(() => {
    ctx?.pin();
  }, [ctx]);
  return <div className="flex flex-col gap-4">{children}</div>;
}

function textOf(message: AgentMessage): string {
  let text = "";
  for (const part of message.parts) {
    if (part.type === "text") text += part.text;
  }
  return text;
}

function isPending(message: AgentMessage | undefined): boolean {
  const part = message?.role === "assistant" ? message.parts.at(-1) : undefined;
  if (part?.type === "text") return part.text.length === 0;
  if (part && "toolCallId" in part) return part.state.startsWith("output-");
  return true;
}

const DEFAULT_SUGGESTIONS = [
  "总结这一页",
  "最近几期《高见》讲了什么？",
  "宝火之争的关键转折点有哪些？",
];

function CopyButton({ text }: { text: string }) {
  const [checked, onClick] = useCopyButton(() => navigator.clipboard.writeText(text));
  return (
    <button
      type="button"
      title={checked ? "已复制" : "复制"}
      aria-label={checked ? "已复制" : "复制"}
      onClick={onClick}
      className={`${buttonVariants({ variant: "ghost" })} size-6 p-0 text-fd-muted-foreground [&_svg]:size-3.5`}
    >
      {checked ? <CheckIcon /> : <CopyIcon />}
    </button>
  );
}

const EMPTY_CITATIONS: ReadonlyMap<number, Passage> = new Map();

const ChatMessage = memo(function ChatMessage({
  message,
  live,
  last,
  citations,
  currentPage,
  renderPart,
  onRetry,
}: {
  message: AgentMessage;
  live: boolean;
  last: boolean;
  citations: ReadonlyMap<number, Passage>;
  currentPage?: ClientContext;
  renderPart: (part: AgentMessage["parts"][number], live: boolean) => ReactNode;
  onRetry: () => void;
}) {
  const text = textOf(message);
  if (message.role === "user") {
    return (
      <div className="flex justify-end motion-safe:animate-fd-roll-in">
        <p className="max-w-[85%] rounded-xl bg-fd-secondary px-3 py-1.5 text-sm whitespace-pre-wrap wrap-break-word text-fd-secondary-foreground">
          {text}
        </p>
      </div>
    );
  }

  return (
    <div className="group/message flex flex-col gap-3 empty:hidden">
      {message.parts.map((part, i) => {
        if (part.type !== "text") {
          return <Fragment key={i}>{renderPart(part, live)}</Fragment>;
        }
        if (!part.text) return null;
        return (
          <ChatMarkdown
            key={i}
            text={part.text}
            live={live && part.state === "streaming"}
            citations={citations}
            currentPage={currentPage}
          />
        );
      })}
      {!live && text && (
        <div
          className={`-ms-1.25 -mt-1 flex items-center motion-safe:animate-fd-fade-in ${
            !last
              ? "opacity-0 transition-opacity group-focus-within/message:opacity-100 group-hover/message:opacity-100 motion-reduce:transition-none pointer-coarse:opacity-100"
              : ""
          }`}
        >
          <CopyButton text={text} />
          {last && (
            <button
              type="button"
              title="重试"
              aria-label="重试"
              onClick={onRetry}
              className={`${buttonVariants({ variant: "ghost" })} size-6 p-0 text-fd-muted-foreground [&_svg]:size-3.5`}
            >
              <RefreshCwIcon />
            </button>
          )}
        </div>
      )}
    </div>
  );
});

export function CustomChatMessages({
  className,
  messages,
  status,
  error,
  onSend,
  onRetry,
  renderPart,
}: {
  className?: string;
  messages: AgentMessage[];
  status: string;
  error?: Error;
  onSend: (text: string) => void;
  onRetry: () => void;
  renderPart: (part: AgentMessage["parts"][number], live: boolean) => ReactNode;
}) {
  const busy = status === "streaming" || status === "submitted";
  const last = messages.at(-1);

  const citationKey = messages
    .flatMap((message) =>
      message.role === "assistant"
        ? message.parts.map((part) => {
            if (part.type === "tool-search" && part.state === "output-available") {
              return `${message.id}:${part.toolCallId}:${part.output?.passages.length ?? 0}`;
            }
            if (part.type === "tool-readPage" && part.state === "output-available" && part.output?.passage) {
              return `${message.id}:${part.toolCallId}:${part.output.passage.n}`;
            }
            return "";
          })
        : message.parts.map((part) =>
            part.type === "data-client"
              ? `${message.id}:client:${part.data?.location ?? ""}`
              : "",
          ),
    )
    .filter(Boolean)
    .join("|");
  const citationsByMessage = useMemo(() => collectCitationsPerMessage(messages), [citationKey]);
  const clientPagesByMessage = useMemo(() => collectClientPagesPerMessage(messages), [citationKey]);

  const turns: AgentMessage[][] = [];
  let current: AgentMessage[] | undefined;

  for (const message of messages) {
    if ((message.role as string) === "system") continue;
    if (message.role === "user" || !current) {
      current = [message];
      turns.push(current);
    } else {
      current.push(message);
    }
  }

  if (turns.length === 0) {
    return (
      <Conversation className={className}>
        <div className="mt-auto flex flex-col">
          <p className="text-lg font-medium tracking-tight motion-safe:animate-fd-roll-in">想问点什么？</p>
          <p className="mt-1 text-sm text-fd-muted-foreground motion-safe:animate-fd-roll-in">
            基于文稿语料检索作答。
          </p>
          <ul aria-label="推荐问题" className="mt-4 flex flex-wrap gap-1.5">
            {DEFAULT_SUGGESTIONS.map((question) => (
              <li key={question} className="motion-safe:animate-fd-roll-in">
                <button
                  type="button"
                  className="flex h-7 items-center rounded-lg border px-3 text-[13px] text-fd-muted-foreground transition-colors hover:bg-fd-accent hover:text-fd-accent-foreground"
                  onClick={() => onSend(question)}
                >
                  {question}
                </button>
              </li>
            ))}
          </ul>
        </div>
      </Conversation>
    );
  }

  return (
    <Conversation className={className}>
      {turns.map((turn, i) => {
        const latest = i === turns.length - 1;
        return (
          <Turn key={turn[0]!.id}>
            {turn.map((message) => (
              <ChatMessage
                key={message.id}
                message={message}
                live={busy && message === last}
                last={message === last}
                citations={citationsByMessage.get(message.id) ?? EMPTY_CITATIONS}
                currentPage={clientPagesByMessage.get(message.id)}
                renderPart={renderPart}
                onRetry={onRetry}
              />
            ))}
            {latest && busy && isPending(last) && (
              <div
                role="status"
                className="flex items-center gap-2 text-sm text-fd-muted-foreground motion-safe:animate-fd-fade-in"
              >
                <span className="size-1.5 rounded-full bg-fd-primary motion-safe:animate-pulse" />
                <span className="motion-safe:animate-pulse">思考中</span>
              </div>
            )}
            {latest && error && (
              <div
                role="alert"
                className="flex items-center gap-3 rounded-lg bg-fd-error/5 py-2 ps-3 pe-2 text-sm ring-1 ring-fd-error/15 motion-safe:animate-fd-roll-in"
              >
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-fd-error" />
                <div className="min-w-0 flex-1">
                  <p>请求失败。</p>
                  <p className="line-clamp-2 text-xs wrap-break-word text-fd-muted-foreground">
                    {error.message}
                  </p>
                </div>
                <button
                  type="button"
                  className={`${buttonVariants({ variant: "outline", size: "sm" })} shrink-0`}
                  onClick={onRetry}
                >
                  再试一次
                </button>
              </div>
            )}
          </Turn>
        );
      })}
    </Conversation>
  );
}
