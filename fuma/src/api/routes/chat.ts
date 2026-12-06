import { Hono } from "hono";
import { env } from "cloudflare:workers";
import { SyncRunRepo } from "@repo/source";
import { createSourceDB } from "@/lib/db/db";
import { handleChat } from "@/lib/agent/chat";
import { createChatMetricsTracker } from "@/lib/agent/observability";
import { checkChatRateLimit, rateLimitResponse, withRateLimitHeaders } from "@/lib/agent/rate-limit";

export const chatRoute = new Hono();

chatRoute.post("/chat", async (c) => {
  const tracker = createChatMetricsTracker({ request: c.req.raw, env });
  const db = createSourceDB(env);
  const limit = await checkChatRateLimit(db.db, c.req.raw);
  if (!limit.allowed) {
    await tracker.flushAsync({
      outcome: "rate_limited",
      statusCode: 429,
      errorCode: `rate_limited:${limit.window ?? "unknown"}`,
    });
    return rateLimitResponse(limit);
  }

  const head = await new SyncRunRepo(db).getHead();
  if (!head?.syncRunId) {
    await tracker.flushAsync({
      outcome: "unavailable",
      statusCode: 503,
      errorCode: "no_published_content",
    });
    return withRateLimitHeaders(c.json({ error: "no_published_content" }, 503), limit);
  }

  const response = await handleChat(c.req.raw, { db, runId: head.syncRunId, env, tracker });
  return withRateLimitHeaders(response, limit);
});
