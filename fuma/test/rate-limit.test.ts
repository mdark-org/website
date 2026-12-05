import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, test } from "vitest";
import {
  checkChatRateLimit,
  clearRateLimitCache,
  evaluateSlidingWindow,
  getClientIp,
  rateLimitResponse,
  withRateLimitHeaders,
  type RateLimitDb,
} from "@/lib/agent/rate-limit";

function createInMemoryRateDb() {
  const dialect = new PgDialect();
  const rows = new Map<string, number[]>();
  let executeCalls = 0;

  const db: RateLimitDb = {
    async execute(query) {
      executeCalls += 1;
      const { params } = dialect.sqlToQuery(query);
      // Parameter order in consumeSlidingWindow:
      // [key, nowMs, cutMin, limMin, cutHour, limHour, cutDay, limDay, nowMs, ...]
      const key = String(params[0]);
      const nowMs = Number(params[1]);
      const cutMin = Number(params[2]);
      const limMin = Number(params[3]);
      const cutHour = Number(params[4]);
      const limHour = Number(params[5]);
      const cutDay = Number(params[6]);
      const limDay = Number(params[7]);

      const existing = rows.get(key);
      if (!existing) {
        rows.set(key, [nowMs]);
        return [{ blocked: false, hits: [nowMs] }];
      }

      const kept = existing.filter((t) => t > cutDay);
      const countMin = kept.filter((t) => t > cutMin).length;
      const countHour = kept.filter((t) => t > cutHour).length;
      const countDay = kept.length;

      const allowed = countMin < limMin && countHour < limHour && countDay < limDay;
      if (allowed) {
        const next = [...kept, nowMs];
        rows.set(key, next);
        return [{ blocked: false, hits: next }];
      }

      rows.set(key, kept);
      return [{ blocked: true, hits: kept }];
    },
  };

  return {
    db,
    get calls() {
      return executeCalls;
    },
  };
}

function reqForIp(headers: Record<string, string> = {}) {
  return new Request("https://example.com/api/chat", {
    method: "POST",
    headers,
  });
}

describe("getClientIp", () => {
  test("prefers cf-connecting-ip over x-forwarded-for", () => {
    const req = reqForIp({
      "cf-connecting-ip": "203.0.113.9",
      "x-forwarded-for": "198.51.100.1, 10.0.0.1",
    });
    expect(getClientIp(req)).toBe("203.0.113.9");
  });

  test("falls back to first x-forwarded-for or local", () => {
    expect(getClientIp(reqForIp({ "x-forwarded-for": "198.51.100.2, 10.0.0.1" }))).toBe("198.51.100.2");
    expect(getClientIp(reqForIp())).toBe("local");
  });
});

describe("evaluateSlidingWindow & checkChatRateLimit", () => {
  beforeEach(() => {
    clearRateLimitCache();
  });

  test("enforces 8 req/min, 20 req/hour, 50 req/day per IP", async () => {
    const mem = createInMemoryRateDb();
    const req = reqForIp({ "cf-connecting-ip": "1.2.3.4" });
    const t0 = 1_700_000_000_000;

    // 8 requests in 1 minute allowed
    for (let i = 0; i < 8; i++) {
      const res = await checkChatRateLimit(mem.db, req, { nowMs: t0 + i * 1000 });
      expect(res.allowed).toBe(true);
      expect(res.remaining.minute).toBe(7 - i);
    }

    // 9th request in same minute blocked and cached in isolate
    const blockedMin = await checkChatRateLimit(mem.db, req, { nowMs: t0 + 10_000 });
    expect(blockedMin.allowed).toBe(false);
    expect(blockedMin.window).toBe("minute");
    expect(blockedMin.retryAfterSec).toBe(50);

    const callsBeforeCacheHit = mem.calls;
    const cachedHit = await checkChatRateLimit(mem.db, req, { nowMs: t0 + 12_000 });
    expect(cachedHit.allowed).toBe(false);
    expect(cachedHit.retryAfterSec).toBe(48);
    expect(mem.calls).toBe(callsBeforeCacheHit);

    // Advance +61s -> 8 more requests allowed (16 total in hour)
    const t1 = t0 + 61_000;
    for (let i = 0; i < 8; i++) {
      const res = await checkChatRateLimit(mem.db, req, { nowMs: t1 + i * 1000 });
      expect(res.allowed).toBe(true);
    }

    // Advance another +61s -> 4 more allowed (20 total in hour), 5th blocked by hour cap
    const t2 = t1 + 61_000;
    for (let i = 0; i < 4; i++) {
      const res = await checkChatRateLimit(mem.db, req, { nowMs: t2 + i * 1000 });
      expect(res.allowed).toBe(true);
      expect(res.remaining.hour).toBe(3 - i);
    }
    const blockedHour = await checkChatRateLimit(mem.db, req, { nowMs: t2 + 10_000 });
    expect(blockedHour.allowed).toBe(false);
    expect(blockedHour.window).toBe("hour");
    expect(blockedHour.remaining.day).toBe(30);

    // Different IP still works cleanly
    const otherIp = await checkChatRateLimit(
      mem.db,
      reqForIp({ "cf-connecting-ip": "5.6.7.8" }),
      { nowMs: t2 + 10_000 },
    );
    expect(otherIp.allowed).toBe(true);
    expect(otherIp.remaining).toEqual({ minute: 7, hour: 19, day: 49 });

    // Advance 61 minutes twice to burn up to 50 req/day
    const t3 = t2 + 3_660_000;
    for (let batch = 0; batch < 2; batch++) {
      for (let i = 0; i < 8; i++) {
        expect((await checkChatRateLimit(mem.db, req, { nowMs: t3 + batch * 61_000 + i * 100 })).allowed).toBe(true);
      }
    }
    for (let i = 0; i < 4; i++) {
      expect((await checkChatRateLimit(mem.db, req, { nowMs: t3 + 122_000 + i * 100 })).allowed).toBe(true);
    }
    // Now 40 total in day. Wait 61 more minutes and send 10 more -> 50 total, 11th blocked by day limit.
    const t4 = t3 + 3_660_000;
    for (let i = 0; i < 8; i++) {
      expect((await checkChatRateLimit(mem.db, req, { nowMs: t4 + i * 100 })).allowed).toBe(true);
    }
    for (let i = 0; i < 2; i++) {
      expect((await checkChatRateLimit(mem.db, req, { nowMs: t4 + 61_000 + i * 100 })).allowed).toBe(true);
    }
    const blockedDay = await checkChatRateLimit(mem.db, req, { nowMs: t4 + 62_000 });
    expect(blockedDay.allowed).toBe(false);
    expect(blockedDay.window).toBe("day");

    // 429 HTTP response formatting
    const httpRes = rateLimitResponse(blockedDay);
    expect(httpRes.status).toBe(429);
    expect(httpRes.headers.get("Retry-After")).toBe(String(blockedDay.retryAfterSec));
    expect(httpRes.headers.get("X-RateLimit-Window")).toBe("day");
    expect(httpRes.headers.get("X-RateLimit-Remaining-Day")).toBe("0");
    expect(await httpRes.text()).toContain("50 次/天");
  });

  test("withRateLimitHeaders attaches X-RateLimit-* headers to allowed responses", async () => {
    const mem = createInMemoryRateDb();
    const res = await checkChatRateLimit(mem.db, reqForIp({ "cf-connecting-ip": "9.8.7.6" }), {
      nowMs: 1_700_000_000_000,
    });
    const wrapped = withRateLimitHeaders(new Response("ok", { status: 200 }), res);

    expect(wrapped.status).toBe(200);
    expect(wrapped.headers.get("X-RateLimit-Limit-Minute")).toBe("8");
    expect(wrapped.headers.get("X-RateLimit-Remaining-Minute")).toBe("7");
    expect(wrapped.headers.get("X-RateLimit-Reset-Minute")).toBe("60");
    expect(wrapped.headers.get("X-RateLimit-Remaining-Hour")).toBe("19");
    expect(wrapped.headers.get("X-RateLimit-Remaining-Day")).toBe("49");
    expect(wrapped.headers.get("Retry-After")).toBeNull();
  });

  test("evaluateSlidingWindow prefers widest violated window", () => {
    const nowMs = 1_700_000_000_000;
    const hits = Array.from({ length: 20 }, (_, i) => nowMs - (20 - i) * 1000);
    const res = evaluateSlidingWindow(hits, nowMs, true);
    expect(res.window).toBe("hour");
    expect(res.retryAfterSec).toBe(3580);
  });
});
