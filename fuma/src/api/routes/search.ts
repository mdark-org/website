import {Hono} from "hono";
import {SearchReadRepo} from "@repo/source/search";
import {SyncRunRepo} from "@repo/source";
import {config} from "@/config";
import {groupSearchHits, type PgSearchHit} from "@/lib/search/pg";

export const searchRoute = new Hono()

searchRoute.get('/search/pg', async (c) => {
  c.header('Cache-Control', 'no-store')
  const queries = c.req.queries('q')
  const tags = c.req.queries('tag')
  const query = (queries?.[0] ?? '').trim()
  const tag = tags?.[0]

  if ((queries?.length ?? 0) > 1 || (tags?.length ?? 0) > 1
    || Array.from(query).length > 256
    || (tag !== undefined && !config.search.tags.some((item) => item.value === tag))) {
    return c.json({error: 'invalid_query'}, 400)
  }
  if (Array.from(query).length < 2) return c.json([])

  const head = await new SyncRunRepo(c.get('db')).getHead()
  if (!head?.syncRunId) return c.json([])

  const hits = await new SearchReadRepo(c.get('db'))
    .searchSections(head.syncRunId, query, { tag, limit: 20 })
  return c.json(groupSearchHits(hits as unknown as PgSearchHit[]))
})
