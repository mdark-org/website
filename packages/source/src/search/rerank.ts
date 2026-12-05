/** OpenAI/SiliconFlow-compatible rerank endpoint. */
export type RerankConfig = {
  baseUrl: string
  apiKey: string
  model: string
}

export type RerankOptions = {
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 5000

/**
 * Scores candidate documents against a query using a cross-encoder reranker.
 * Returns scores aligned by index with `documents`, or `null` when reranking is
 * unconfigured, fails, or times out so callers fall back to RRF ordering.
 */
export async function rerankDocuments(
  config: RerankConfig,
  query: string,
  documents: string[],
  options: RerankOptions = {},
): Promise<number[] | null> {
  if (documents.length <= 1 || !config.baseUrl || !config.apiKey || !config.model || !query.trim()) {
    return null
  }
  const url = `${config.baseUrl.replace(/\/+$/, '')}/rerank`
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: config.model,
        query,
        documents,
        return_documents: false,
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    })
    if (!response.ok) {
      console.error(`Rerank API ${response.status}: ${(await response.text()).slice(0, 300)}`)
      return null
    }
    const body = await response.json() as {
      results?: { index: number; relevance_score: number }[]
    }
    if (!Array.isArray(body.results)) return null
    const scores = new Array<number>(documents.length).fill(0)
    for (const item of body.results) {
      if (Number.isInteger(item.index) && item.index >= 0 && item.index < documents.length) {
        scores[item.index] = Number(item.relevance_score) || 0
      }
    }
    return scores
  } catch (error) {
    console.error('Rerank request failed', error)
    return null
  }
}
