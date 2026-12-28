import { describe, expect, it } from "vitest";
import { withPublicCacheHeaders } from "../src/lib/cache";

function req(url: string, init?: RequestInit) {
  return new Request(url, init);
}

function res(status = 200, headers?: HeadersInit) {
  return new Response("ok", { status, headers });
}

describe("withPublicCacheHeaders", () => {
  it("adds edge cache headers to home and changelog pages", () => {
    for (const path of ["/", "/changelog"]) {
      const out = withPublicCacheHeaders(req(`https://mdark.org${path}`), res(200));
      expect(out.headers.get("Cache-Control")).toBe("public, max-age=60");
      expect(out.headers.get("Cloudflare-CDN-Cache-Control")).toBe(
        "public, max-age=300, stale-while-revalidate=86400",
      );
      expect(out.headers.get("Cache-Tag")).toBe("pages");
    }
  });

  it("adds edge cache headers to docs HTML, markdown, and llms.mdx routes", () => {
    for (const path of [
      "/docs/refnews/0601_0700/refnews_0692",
      "/docs/refnews/0601_0700/refnews_0692.md",
      "/llms.mdx/docs/refnews/0601_0700/refnews_0692",
    ]) {
      const out = withPublicCacheHeaders(req(`https://mdark.org${path}`), res(200));
      expect(out.headers.get("Cache-Control")).toBe("public, max-age=60");
      expect(out.headers.get("Cloudflare-CDN-Cache-Control")).toBe(
        "public, max-age=300, stale-while-revalidate=86400",
      );
      expect(out.headers.get("Cache-Tag")).toBe("docs");
      expect(out.headers.get("Cloudflare-CDN-Cache-Control")).not.toContain("s-maxage");
    }
  });

  it("adds longer edge cache headers to RSS feeds and sitemap", () => {
    for (const path of ["/rss", "/rss/btnews", "/sitemap.xml"]) {
      const out = withPublicCacheHeaders(req(`https://mdark.org${path}`), res(200));
      expect(out.headers.get("Cache-Control")).toBe("public, max-age=300");
      expect(out.headers.get("Cloudflare-CDN-Cache-Control")).toBe(
        "public, max-age=1800, stale-while-revalidate=86400",
      );
      expect(out.headers.get("Cache-Tag")).toBe("feeds");
    }
  });

  it("caches robots.txt 200 and /tg 301 redirect", () => {
    const robots = withPublicCacheHeaders(req("https://mdark.org/robots.txt"), res(200));
    expect(robots.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(robots.headers.get("Cache-Tag")).toBe("static-meta");

    const tg = withPublicCacheHeaders(req("https://mdark.org/tg"), res(301));
    expect(tg.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(tg.headers.get("Cache-Tag")).toBe("redirects");

    const tg200 = withPublicCacheHeaders(req("https://mdark.org/tg"), res(200));
    expect(tg200.headers.get("Cache-Control")).toBeNull();
  });

  it("never caches API routes, _serverFn, non-GET, or non-200 responses", () => {
    const cases: Array<[Request, Response]> = [
      [req("https://mdark.org/api/search/pg?q=test"), res(200)],
      [req("https://mdark.org/api/auth/session"), res(200)],
      [req("https://mdark.org/api/comments/abc"), res(200)],
      [req("https://mdark.org/_serverFn/abc"), res(200)],
      [req("https://mdark.org/docs/foo", { method: "POST" }), res(200)],
      [req("https://mdark.org/docs/missing"), res(404)],
      [req("https://mdark.org/docs"), res(307)],
      [req("https://mdark.org/docs/foo"), res(500)],
    ];
    for (const [r, resp] of cases) {
      const out = withPublicCacheHeaders(r, resp);
      expect(out.headers.get("Cloudflare-CDN-Cache-Control"), `${r.method} ${r.url} ${resp.status}`).toBeNull();
    }
  });

  it("respects HEAD requests and skips when authorization, set-cookie, or existing cache headers exist", () => {
    const head = withPublicCacheHeaders(req("https://mdark.org/docs/a", { method: "HEAD" }), res(200));
    expect(head.headers.get("Cache-Tag")).toBe("docs");

    const auth = withPublicCacheHeaders(
      req("https://mdark.org/docs/a", { headers: { authorization: "Bearer x" } }),
      res(200),
    );
    expect(auth.headers.get("Cache-Control")).toBeNull();

    const setCookie = withPublicCacheHeaders(
      req("https://mdark.org/docs/a"),
      res(200, { "set-cookie": "sid=1" }),
    );
    expect(setCookie.headers.get("Cache-Control")).toBeNull();

    const existing = withPublicCacheHeaders(
      req("https://mdark.org/docs/a"),
      res(200, { "cache-control": "no-store" }),
    );
    expect(existing.headers.get("Cache-Control")).toBe("no-store");
    expect(existing.headers.get("Cloudflare-CDN-Cache-Control")).toBeNull();

    const existingCdn = withPublicCacheHeaders(
      req("https://mdark.org/docs/a"),
      res(200, { "cloudflare-cdn-cache-control": "no-store" }),
    );
    expect(existingCdn.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
  });
});
