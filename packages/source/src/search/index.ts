export { indexRunSections, chunkRunSections, type SectionIndexResult, type ChunkIndexResult } from './pg-index'
export {
  embedMissingChunks,
  embedTexts,
  embeddingSpace,
  EMBEDDING_BATCH,
  type EmbeddingConfig,
  type EmbedMissingResult,
} from './embed'
export { SearchReadRepo, type SearchSectionHit } from '../db/search-read.repo'
export {
  RetrievalRepo,
  buildPgroongaQueries,
  clearSearchCaches,
  extractKeywordTerms,
  parseDateBound,
  selectPassageWindow,
  type ChannelInfo,
  type DateRangeFilter,
  type ListRecentOptions,
  type ListRecentResult,
  type ReadPageOptions,
  type ReadPageResult,
  type RecentPageItem,
  type RetrievedSection,
  type RetrieveMetrics,
  type RetrieveOptions,
} from './retrieve'
export { rerankDocuments, type RerankConfig, type RerankOptions } from './rerank'
