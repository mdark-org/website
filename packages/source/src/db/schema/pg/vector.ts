import { halfvec, index, integer, primaryKey, serial, smallint, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { mdarkSchema } from "./namespace";

/**
 * Derived from page_sections: one heading can span several chunks.
 * (revision_id, section_ordinal) points at page_sections(revision_id, ordinal).
 */
export const sectionChunk = mdarkSchema.table(
  "section_chunks",
  {
    id: serial("id").primaryKey(),
    revisionId: text("revision_id").notNull(),
    sectionOrdinal: integer("section_ordinal").notNull(),
    chunkOrdinal: integer("chunk_ordinal").notNull(),
    // Chunks are rebuilt when the chunker changes; the version is part of the reuse key.
    chunkerVersion: smallint("chunker_version").notNull(),
    content: text("content").notNull(),
    contentHash: text("content_hash").notNull(),
  },
  (t) => [
    uniqueIndex("section_chunks_key").on(t.revisionId, t.sectionOrdinal, t.chunkOrdinal),
    index("section_chunks_hash").on(t.contentHash),
  ],
);

/**
 * Fixed by the embedding model. Changing it needs a migration that rebuilds
 * the column and the HNSW index, so it is a schema constant, not an env var.
 */
export const EMBEDDING_DIMENSIONS = 2560;

/**
 * Content-addressed vectors: identical chunk text under the same model shares one row.
 * model carries the vector space identity as "<model>@<dim>".
 */
export const sectionEmbedding = mdarkSchema.table(
  "section_embeddings",
  {
    contentHash: text("content_hash").notNull(),
    model: text("model").notNull(),
    embedding: halfvec("embedding", { dimensions: EMBEDDING_DIMENSIONS }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.contentHash, t.model] }),
    index("section_embeddings_hnsw")
      .using("hnsw", t.embedding.op("halfvec_cosine_ops"))
      .with({ m: 16, ef_construction: 64 }),
  ],
);

export type SectionChunk = typeof sectionChunk.$inferSelect;
export type SectionChunks = NewSectionChunk[];
export type NewSectionChunk = typeof sectionChunk.$inferInsert;
