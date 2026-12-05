import { sql } from "drizzle-orm";

export type RateLimitDb = {
  execute: (query: ReturnType<typeof sql>) => Promise<unknown>;
};

export type RateWindow = "minute" | "hour" | "day";

export type RateWindowConfig = {
  name: "minute" | "hour" | "day";
  windowMs: number;
  limit: number;
};

export const IP_RATE_WINDOWS: readonly RateWindowConfig[] = [
  { name: "minute", windowMs: 60_000, limit: 8 },
  { name: "hour", windowMs: 3_600_000, limit: 20 },
  { name: "day", windowMs: 86_400_000, limit: 50 },
] as const;

export type RateLimitCounts = {
  minute: number;
  hour: number;
  day: number;
};

export type RateLimitResult = {
  allowed: boolean;
  window?: RateWindow;
  retryAfterSec: number;
  limits: RateLimitCounts;
  remaining: RateLimitCounts;
  resetSec: RateLimitCounts;
};

type CachedBlock = {
  untilMs: number;
  window: RateWindow;
  remaining: RateLimitCounts;
  resetDeadlinesMs: RateLimitCounts;
};

const MAX_BLOCK_CACHE_SIZE = 4096;
const isolateBlockCache = new Map<string, CachedBlock>();

function getCachedBlock(cacheKey: string, nowMs: number): CachedBlock | undefined {
  const entry = isolateBlockCache.get(cacheKey);
  if (!entry) return undefined;
  if (entry.untilMs <= nowMs) {
    isolateBlockCache.delete(cacheKey);
    return undefined;
  }
  return entry;
}

function setCachedBlock(cacheKey: string, entry: CachedBlock, nowMs: number) {
  if (isolateBlockCache.size >= MAX_BLOCK_CACHE_SIZE) {
    for (const [key, val] of isolateBlockCache) {
      if (val.untilMs <= nowMs) isolateBlockCache.delete(key);
    }
    if (isolateBlockCache.size >= MAX_BLOCK_CACHE_SIZE) {
      const oldest = isolateBlockCache.keys().next().value;
      if (oldest !== undefined) isolateBlockCache.delete(oldest);
    }
  }
  isolateBlockCache.set(cacheKey, entry);
}

/** Visible for unit tests. */
export function clearRateLimitCache() {
  isolateBlockCache.clear();
}

export function getClientIp(request: Request): string {
  const cfIp = request.headers.get("cf-connecting-ip");
  const xff = request.headers.get("x-forwarded-for")?.split(",")[0];
  const realIp = request.headers.get("x-real-ip");
  const raw = (cfIp || xff || realIp || "").trim().toLowerCase();
  const clean = raw.replace(/[^0-9a-f.:_-]/g, "").slice(0, 64);
  return clean || "local";
}

function windowResetSec(bucket: readonly number[], windowMs: number, nowMs: number): number {
  if (bucket.length === 0) return 0;
  const oldest = Math.min(...bucket);
  return Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
}

/**
 * Computes sliding-window remaining quota and blocking retry-after from recorded timestamps.
 * Expects `hits` BEFORE recording the current request when `blocked === true`, or AFTER
 * recording when `blocked === false`.
 */
export function evaluateSlidingWindow(
  hits: readonly number[],
  nowMs: number,
  blocked: boolean,
  windows: readonly RateWindowConfig[] = IP_RATE_WINDOWS,
): RateLimitResult {
  const minWin = windows.find((w) => w.name === "minute")!;
  const hourWin = windows.find((w) => w.name === "hour")!;
  const dayWin = windows.find((w) => w.name === "day")!;

  const counts = {
    minute: hits.filter((t) => t > nowMs - minWin.windowMs),
    hour: hits.filter((t) => t > nowMs - hourWin.windowMs),
    day: hits.filter((t) => t > nowMs - dayWin.windowMs),
  };

  const limits: RateLimitCounts = {
    minute: minWin.limit,
    hour: hourWin.limit,
    day: dayWin.limit,
  };
  const remaining: RateLimitCounts = {
    minute: Math.max(0, minWin.limit - counts.minute.length),
    hour: Math.max(0, hourWin.limit - counts.hour.length),
    day: Math.max(0, dayWin.limit - counts.day.length),
  };
  const resetSec: RateLimitCounts = {
    minute: windowResetSec(counts.minute, minWin.windowMs, nowMs),
    hour: windowResetSec(counts.hour, hourWin.windowMs, nowMs),
    day: windowResetSec(counts.day, dayWin.windowMs, nowMs),
  };

  if (!blocked) {
    return { allowed: true, retryAfterSec: 0, limits, remaining, resetSec };
  }

  // Prefer reporting the widest blocking window so users get accurate wait guidance.
  const priorityOrder: readonly RateWindowConfig[] = [dayWin, hourWin, minWin];
  let blockingWindow: RateWindow = "minute";
  let retryAfterSec = 1;
  let picked = false;

  for (const win of priorityOrder) {
    const bucket = counts[win.name];
    if (bucket.length >= win.limit && bucket.length > 0) {
      const waitSec = resetSec[win.name];
      if (!picked) {
        blockingWindow = win.name;
        picked = true;
      }
      if (waitSec > retryAfterSec) {
        retryAfterSec = waitSec;
      }
    }
  }

  return {
    allowed: false,
    window: blockingWindow,
    retryAfterSec,
    limits,
    remaining,
    resetSec,
  };
}

type RateRow = {
  blocked: boolean;
  hits: unknown[];
};

function extractRows(res: unknown): RateRow[] {
  if (Array.isArray(res)) return res as RateRow[];
  if (res && typeof res === "object" && "rows" in res && Array.isArray((res as { rows: unknown }).rows)) {
    return (res as { rows: RateRow[] }).rows;
  }
  return [];
}

async function consumeSlidingWindow(
  db: RateLimitDb,
  key: string,
  nowMs: number,
  windows: readonly RateWindowConfig[],
): Promise<RateLimitResult> {
  const minWin = windows.find((w) => w.name === "minute")!;
  const hourWin = windows.find((w) => w.name === "hour")!;
  const dayWin = windows.find((w) => w.name === "day")!;

  const cutMin = nowMs - minWin.windowMs;
  const cutHour = nowMs - hourWin.windowMs;
  const cutDay = nowMs - dayWin.windowMs;

  const raw = await db.execute(sql`
    INSERT INTO "mdark"."chat_rate_limits" ("key", "hits", "blocked", "updated_at")
    VALUES (${key}, ARRAY[${nowMs}::double precision], false, now())
    ON CONFLICT ("key") DO UPDATE SET
      "hits" = CASE
        WHEN (SELECT count(*) FROM unnest("mdark"."chat_rate_limits"."hits") t WHERE t > ${cutMin}::double precision) < ${minWin.limit}::int
         AND (SELECT count(*) FROM unnest("mdark"."chat_rate_limits"."hits") t WHERE t > ${cutHour}::double precision) < ${hourWin.limit}::int
         AND (SELECT count(*) FROM unnest("mdark"."chat_rate_limits"."hits") t WHERE t > ${cutDay}::double precision) < ${dayWin.limit}::int
        THEN ARRAY(SELECT t FROM unnest("mdark"."chat_rate_limits"."hits") t WHERE t > ${cutDay}::double precision) || ${nowMs}::double precision
        ELSE ARRAY(SELECT t FROM unnest("mdark"."chat_rate_limits"."hits") t WHERE t > ${cutDay}::double precision)
      END,
      "blocked" = NOT (
        (SELECT count(*) FROM unnest("mdark"."chat_rate_limits"."hits") t WHERE t > ${cutMin}::double precision) < ${minWin.limit}::int
        AND (SELECT count(*) FROM unnest("mdark"."chat_rate_limits"."hits") t WHERE t > ${cutHour}::double precision) < ${hourWin.limit}::int
        AND (SELECT count(*) FROM unnest("mdark"."chat_rate_limits"."hits") t WHERE t > ${cutDay}::double precision) < ${dayWin.limit}::int
      ),
      "updated_at" = now()
    RETURNING "blocked", "hits"
  `);

  const row = extractRows(raw)[0];
  if (!row) {
    return {
      allowed: true,
      retryAfterSec: 0,
      limits: { minute: minWin.limit, hour: hourWin.limit, day: dayWin.limit },
      remaining: { minute: minWin.limit - 1, hour: hourWin.limit - 1, day: dayWin.limit - 1 },
      resetSec: {
        minute: Math.ceil(minWin.windowMs / 1000),
        hour: Math.ceil(hourWin.windowMs / 1000),
        day: Math.ceil(dayWin.windowMs / 1000),
      },
    };
  }

  const hits = Array.isArray(row.hits) ? row.hits.map(Number).filter(Number.isFinite) : [];
  return evaluateSlidingWindow(hits, nowMs, Boolean(row.blocked), windows);
}

export async function checkChatRateLimit(
  db: RateLimitDb,
  request: Request,
  options?: { nowMs?: number },
): Promise<RateLimitResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const ip = getClientIp(request);
  const ipKey = `ip:${ip}`;

  const cachedIpBlock = getCachedBlock(ipKey, nowMs);
  if (cachedIpBlock) {
    return {
      allowed: false,
      window: cachedIpBlock.window,
      retryAfterSec: Math.max(1, Math.ceil((cachedIpBlock.untilMs - nowMs) / 1000)),
      limits: { minute: 8, hour: 20, day: 50 },
      remaining: cachedIpBlock.remaining,
      resetSec: {
        minute: Math.max(0, Math.ceil((cachedIpBlock.resetDeadlinesMs.minute - nowMs) / 1000)),
        hour: Math.max(0, Math.ceil((cachedIpBlock.resetDeadlinesMs.hour - nowMs) / 1000)),
        day: Math.max(0, Math.ceil((cachedIpBlock.resetDeadlinesMs.day - nowMs) / 1000)),
      },
    };
  }

  const ipResult = await consumeSlidingWindow(db, ipKey, nowMs, IP_RATE_WINDOWS);
  if (!ipResult.allowed && ipResult.window) {
    setCachedBlock(
      ipKey,
      {
        untilMs: nowMs + ipResult.retryAfterSec * 1000,
        window: ipResult.window,
        remaining: ipResult.remaining,
        resetDeadlinesMs: {
          minute: nowMs + ipResult.resetSec.minute * 1000,
          hour: nowMs + ipResult.resetSec.hour * 1000,
          day: nowMs + ipResult.resetSec.day * 1000,
        },
      },
      nowMs,
    );
  }

  return ipResult;
}

export function rateLimitHeaders(result: RateLimitResult): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Limit-Minute": String(result.limits.minute),
    "X-RateLimit-Limit-Hour": String(result.limits.hour),
    "X-RateLimit-Limit-Day": String(result.limits.day),
    "X-RateLimit-Remaining-Minute": String(result.remaining.minute),
    "X-RateLimit-Remaining-Hour": String(result.remaining.hour),
    "X-RateLimit-Remaining-Day": String(result.remaining.day),
    "X-RateLimit-Reset-Minute": String(result.resetSec.minute),
    "X-RateLimit-Reset-Hour": String(result.resetSec.hour),
    "X-RateLimit-Reset-Day": String(result.resetSec.day),
  };
  if (!result.allowed) {
    headers["Retry-After"] = String(Math.max(1, result.retryAfterSec));
    if (result.window) headers["X-RateLimit-Window"] = result.window;
  }
  return headers;
}

export function withRateLimitHeaders(response: Response, result: RateLimitResult): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(rateLimitHeaders(result))) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function formatRateLimitMessage(result: RateLimitResult): string {
  const sec = Math.max(1, result.retryAfterSec);
  switch (result.window) {
    case "minute":
      return `请求过于频繁（每分钟最多 ${result.limits.minute} 次），请 ${sec} 秒后再试。`;
    case "hour": {
      const mins = Math.max(1, Math.ceil(sec / 60));
      return `每小时对话次数已达上限（${result.limits.hour} 次/小时），请约 ${mins} 分钟后再试或直接使用站点搜索。`;
    }
    case "day":
      return `今日对话次数已达上限（${result.limits.day} 次/天），请明天再试或直接使用站点搜索。`;
    default:
      return `请求过于频繁，请 ${sec} 秒后再试。`;
  }
}

export function rateLimitResponse(result: RateLimitResult): Response {
  return new Response(formatRateLimitMessage(result), {
    status: 429,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      ...rateLimitHeaders(result),
    },
  });
}
