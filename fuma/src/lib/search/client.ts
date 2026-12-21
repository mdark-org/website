import type { SortedResult } from 'fumadocs-core/search'
import { z } from 'zod'

const endpoint = '/api/search/pg'

const results = z.array(z.object({
  id: z.string(), url: z.string(), type: z.enum(['page', 'heading', 'text']),
  content: z.string(), breadcrumbs: z.array(z.string()).optional(),
}))

/**
 * Search function for `useSearch()` of fumadocs-core. Each call aborts the
 * previous request, so `cancel()` leaves no request in flight.
 */
export function createPgSearch({ tag, enabled = true, fetcher = fetch }: {
  tag?: string; enabled?: boolean; fetcher?: typeof fetch
} = {}): ((query: string) => Promise<SortedResult[]>) & { cancel(): void } {
  let controller: AbortController | undefined
  const search = async (query: string): Promise<SortedResult[]> => {
    controller?.abort()
    query = query.trim()
    if (!enabled || Array.from(query).length < 2) return []
    const current = new AbortController()
    controller = current
    const params = new URLSearchParams({ q: query })
    if (tag) params.set('tag', tag)
    const response = await fetcher(`${endpoint}?${params}`, { signal: current.signal, cache: 'no-store' })
    current.signal.throwIfAborted()
    if (!response.ok) throw new Error(`Search request failed (${response.status}).`)
    const data: unknown = await response.json()
    current.signal.throwIfAborted()
    return results.parse(data)
  }
  return Object.assign(search, {
    cancel() { controller?.abort() },
  })
}
