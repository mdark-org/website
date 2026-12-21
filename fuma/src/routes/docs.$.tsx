import { createFileRoute } from "@tanstack/react-router";
import { Fragment, useMemo } from "react";
import { jsx, jsxs } from "react/jsx-runtime";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { DocsLayout } from "@/components/ai-layout";
import {
  DocsPage,
  DocsDescription,
  DocsTitle,
  DocsBody,
  MarkdownCopyButton,
  ViewOptionsPopover,
} from "fumadocs-ui/layouts/docs/page";
import defaultMdxComponents from "fumadocs-ui/mdx";
import { getDocument } from "@/lib/content.functions";
import { baseOptions } from "@/lib/layout.shared";
import { icon } from "@/lib/source/icon";
import { config } from "@/config";
import Video from "@/components/video";
import { Comments } from "@/components/comment";
import { ImageZoom } from "@/components/image-zoom";

export const Route = createFileRoute("/docs/$")({
  server: {
    handlers: {
      GET: async ({ params, next }) => {
        const splat = params._splat ?? "";
        if (!splat.endsWith(".md")) return next();
        const { source } = await import("@/lib/source");
        const page = await source.getPageBySlug(["docs", ...splat.slice(0, -3).split("/")]);
        if (!page) return new Response("404 not found", { status: 404 });
        return new Response(page.content ?? "", {
          headers: { "content-type": "text/markdown; charset=utf-8" },
        });
      },
    },
  },
  loader: ({ params }) => getDocument({ data: params._splat }),
  head: ({ loaderData }) => {
    if (!loaderData) return {};
    const { page, datasource } = loaderData;
    const title = page.data?.title ?? page.name;
    const description = page.data?.description ?? "MDARK";
    return {
      meta: [
        { title },
        { name: "description", content: description },
        {
          name: "keywords",
          content: [
            page.name,
            ...(page.data?.tags ?? []),
            datasource?.name,
            "MDARK",
            "mdark",
            "markdown-archive",
          ]
            .filter(Boolean)
            .join(","),
        },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
        { property: "og:url", content: new URL(page.url, config.baseUrl).href },
        { property: "og:type", content: "article" },
      ],
      links: [{ rel: "icon", href: datasource?.icon ?? "/favicon.ico" }],
    };
  },
  component: DocumentPage,
});

function DocumentPage() {
  const { page, navigation, compiled } = Route.useLoaderData();
  const body = useMemo(
    () =>
      toJsxRuntime(compiled.tree, {
        Fragment,
        jsx,
        jsxs,
        components: {
          ...defaultMdxComponents,
          img: ({ src, alt, ...props }) =>
            typeof src === "string" ? (
              <ImageZoom {...props} src={src} alt={alt ?? ""} width={800} height={400} />
            ) : null,
        },
      }),
    [compiled.tree],
  );
  const metadata = page.data;
  const markdownUrl = encodeURI(`${page.url}.md`);

  return (
    <DocsLayout
      {...baseOptions}
      tree={navigation.tree}
      tabs={navigation.tabs.map((tab) => ({ ...tab, icon: icon(tab.icon) }))}
    >
      <DocsPage
        toc={compiled.toc}
        tableOfContent={{ enabled: false }}
        slots={{
          // Replaces the footer slot, same as the removed `footer.component` option.
          // PageFooter is not used here on purpose: it adds prev/next pagination.
          footer: () =>
            config.enableComment && metadata?.bvid ? <Comments page={metadata.bvid} /> : null,
        }}
      >
        <DocsTitle>{metadata?.title ?? page.name}</DocsTitle>
        <DocsDescription>{metadata?.description}</DocsDescription>
        <div className="flex flex-wrap items-center gap-2 border-b pb-6">
          <MarkdownCopyButton markdownUrl={markdownUrl} />
          <ViewOptionsPopover markdownUrl={markdownUrl} />
        </div>
        <DocsBody>
          <Video
            bvid={metadata?.bvid}
            ytid={metadata?.ytid}
            wbid={metadata?.wbid}
            xgid={metadata?.xgid}
            className="rounded-md m-3"
            iframeClassname="rounded-md"
          />
          {body}
        </DocsBody>
      </DocsPage>
    </DocsLayout>
  );
}
