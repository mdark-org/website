import { RootProvider } from "fumadocs-ui/provider/tanstack";
import type { ReactNode } from "react";
import { aiChatTranslations } from "@/lib/ai-chat";
import DocsSearchDialog from "./search-dialog";

export function Provider({ children }: { children: ReactNode }) {
  // RootProvider passes `i18n.translations` to the translation provider, so
  // the AI panel strings resolve for the whole tree.
  return (
    <RootProvider
      search={{ SearchDialog: DocsSearchDialog }}
      i18n={{ translations: aiChatTranslations }}
    >
      {children}
    </RootProvider>
  );
}
