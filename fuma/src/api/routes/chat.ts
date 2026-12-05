import { Hono } from "hono";
import { env } from "cloudflare:workers";
import { SyncRunRepo } from "@repo/source";
import { createSourceDB } from "@/lib/db/db";
import { handleChat } from "@/lib/agent/chat";
import { checkChatRateLimit, rateLimitResponse, withRateLimitHeaders } from "@/lib/agent/rate-limit";

export const chatRoute = new Hono();

chatRoute.post("/chat", async (c) => {
  const db = createSourceDB(env);
  const limit = await checkChatRateLimit(db.db, c.req.raw);
  if (!limit.allowed) return rateLimitResponse(limit);

  const head = await new SyncRunRepo(db).getHead();
  const response = !head?.syncRunId
    ? c.json({ error: "no_published_content" }, 503)
    : await handleChat(c.req.raw, { db, runId: head.syncRunId, env });
  return withRateLimitHeaders(response, limit);
});
