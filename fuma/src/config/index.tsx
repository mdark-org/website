import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";
import type { FeedOptions } from "feed";
import { Rss } from "lucide-react";
import TelegramIcon from "@/components/icons/telegram";

type Config = {
  title: string;
  description: string;
  enableComment: boolean;
  sponsorUrl: string;
  github: {
    owner: string;
    repo: string;
    sha: string;
  };
  search: {
    tags: SearchItem[];
    defaultSearchTag?: string | undefined;
    backend: "pg" | "algolia";
  };
  feed?: Partial<FeedOptions>;
  baseUrl: string;
  fuma: {
    baseLayout: BaseLayoutProps;
  };
};

const baseUrl = import.meta.env?.VITE_BASE_URL ?? "https://mdark.org";
const sponsorUrl = import.meta.env?.VITE_SPONSOR_URL ?? "https://github.com/sponsors/mdark-org";

type SearchItem = { name: string; value: string };

const searchTags = [
  { name: "参考信息", value: "refnews" },
  { name: "睡前消息", value: "btnews" },
  { name: "高见", value: "opinion" },
  { name: "讲点黑话", value: "slang" },
  { name: "Koala聊开源", value: "koala-oss" },
];

const defaultSearchTag = undefined;


export const tgLink = `https://t.me/mdark_org`;

export const config: Config = {
  enableComment: true,
  title: "MDARK",
  description: "MDARK",
  sponsorUrl,
  github: { owner: "mdark-org", repo: "website", sha: "main" },
  baseUrl: baseUrl,
  search: { tags: searchTags, defaultSearchTag, backend: "pg" },
  feed: {
    title: "MDARK",
    description: "MDARK",
    id: baseUrl,
    link: baseUrl,
  } as FeedOptions,
  fuma: {
    baseLayout: {
      nav: {
        title: <>MDARK</>,
      },
      links: [
        { type: "icon", url: `/rss`, icon: <Rss />, label: "RSS" },
        { type: "icon", url: `/tg`, icon: <TelegramIcon />, label: "Telegram" },
      ],
    } as BaseLayoutProps,
  },
};
