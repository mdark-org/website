export interface CachePolicy {
  cacheControl: string;
  cdnCacheControl: string;
  cacheTag: string;
  allowedStatuses: readonly number[];
}

const PAGE_POLICY: CachePolicy = {
  cacheControl: "public, max-age=60",
  cdnCacheControl: "public, max-age=300, stale-while-revalidate=86400",
  cacheTag: "pages",
  allowedStatuses: [200],
};

const DOC_POLICY: CachePolicy = {
  cacheControl: "public, max-age=60",
  cdnCacheControl: "public, max-age=300, stale-while-revalidate=86400",
  cacheTag: "docs",
  allowedStatuses: [200],
};

const FEED_POLICY: CachePolicy = {
  cacheControl: "public, max-age=300",
  cdnCacheControl: "public, max-age=1800, stale-while-revalidate=86400",
  cacheTag: "feeds",
  allowedStatuses: [200],
};

const STATIC_META_POLICY: CachePolicy = {
  cacheControl: "public, max-age=86400",
  cdnCacheControl: "public, max-age=86400, stale-while-revalidate=86400",
  cacheTag: "static-meta",
  allowedStatuses: [200],
};

const REDIRECT_POLICY: CachePolicy = {
  cacheControl: "public, max-age=86400",
  cdnCacheControl: "public, max-age=86400, stale-while-revalidate=86400",
  cacheTag: "redirects",
  allowedStatuses: [301],
};

export function matchPublicCachePolicy(pathname: string): CachePolicy | null {
  if (pathname === "/" || pathname === "/changelog") {
    return PAGE_POLICY;
  }
  if (pathname.startsWith("/docs/") || pathname.startsWith("/llms.mdx/docs/")) {
    return DOC_POLICY;
  }
  if (pathname === "/rss" || pathname.startsWith("/rss/") || pathname === "/sitemap.xml") {
    return FEED_POLICY;
  }
  if (pathname === "/robots.txt") {
    return STATIC_META_POLICY;
  }
  if (pathname === "/tg") {
    return REDIRECT_POLICY;
  }
  return null;
}

/**
 * Attach RFC 9111 + Cloudflare-CDN-Cache-Control headers to public read-only
 * responses so Workers Cache serves repeat requests from the edge without
 * invoking the Worker or hitting Postgres.
 *
 * Avoids `s-maxage` because Workers Cache does not serve stale responses
 * when `s-maxage` is present, even alongside `stale-while-revalidate`.
 */
export function withPublicCacheHeaders(request: Request, response: Response): Response {
  if (request.method !== "GET" && request.method !== "HEAD") return response;
  if (request.headers.has("authorization")) return response;
  if (response.headers.has("set-cookie")) return response;
  if (
    response.headers.has("cache-control") ||
    response.headers.has("cdn-cache-control") ||
    response.headers.has("cloudflare-cdn-cache-control")
  ) {
    return response;
  }

  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return response;
  }

  const policy = matchPublicCachePolicy(pathname);
  if (!policy || !policy.allowedStatuses.includes(response.status)) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.set("Cache-Control", policy.cacheControl);
  headers.set("Cloudflare-CDN-Cache-Control", policy.cdnCacheControl);
  headers.set("Cache-Tag", policy.cacheTag);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
