import type { SourceDatabase } from "@repo/source";
import { Hono } from "hono";
import { env } from "cloudflare:workers";
import { chatRoute } from "@/api/routes/chat.ts";
import { searchRoute } from "@/api/routes/search.ts";
import { sync } from "../api/routes/sync.ts";
import { createAuth } from "@/lib/auth.ts";
import { uploadHandler } from "@/lib/uploadthing.ts";
import { createComments } from "@/lib/comments.server";
import { createSourceDB } from "@/lib/db/db";

declare module "hono" {
  interface ContextVariableMap {
    db: SourceDatabase;
  }
}

const app = new Hono().basePath("/api");

app.use(async (c, next) => {
  c.set("db", createSourceDB(env));
  await next();
});

app.on(["POST", "GET"], "/auth/*", (c) => {
  return createAuth().handler(c.req.raw);
});
app.route("/", searchRoute);
app.route("/", chatRoute);
app.all("/comments/*", (context) => createComments().fetch(context.req.raw));
app.all("/uploadthing", (context) => uploadHandler(context.req.raw));
app.route("/", sync);

export default app;
