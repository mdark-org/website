"use client";

import { DocsLayout as Layout, type DocsLayoutProps } from "fumadocs-ui/layouts/docs";
import { AIChatPanel, useAIChat } from "@fumadocs/ai-chat";
import { AIChat } from "@/lib/ai-chat";

/**
 * The docs layout with the ask panel. It is the only way to open the chat:
 * the panel docks beside the page on wide viewports and floats over it on
 * small ones, so the page's TOC gives way while it is open.
 */
export function DocsLayout(props: DocsLayoutProps) {
  return (
    <AIChat>
      <ChatLayout {...props} />
    </AIChat>
  );
}

function ChatLayout(props: DocsLayoutProps) {
  const { open, setOpen } = useAIChat();
  return (
    <Layout
      {...props}
      aiChat={{ open, onOpenChange: setOpen, panel: <AIChatPanel />, trigger: true }}
    />
  );
}
