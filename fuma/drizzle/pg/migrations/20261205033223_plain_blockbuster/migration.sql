-- pgvector >= 0.7 (halfvec + HNSW halfvec ops) must be enabled on the target
-- database. Extensions are provisioned outside migrations, same as pgroonga.
CREATE TABLE IF NOT EXISTS "mdark"."section_chunks" (
	"id" serial PRIMARY KEY,
	"revision_id" text NOT NULL,
	"section_ordinal" integer NOT NULL,
	"chunk_ordinal" integer NOT NULL,
	"chunker_version" smallint NOT NULL,
	"content" text NOT NULL,
	"content_hash" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mdark"."section_embeddings" (
	"content_hash" text NOT NULL,
	"model" text NOT NULL,
	"embedding" halfvec(2560) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "section_embeddings_pkey" PRIMARY KEY("content_hash","model")
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "section_chunks_key" ON "mdark"."section_chunks" ("revision_id","section_ordinal","chunk_ordinal");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "section_chunks_hash" ON "mdark"."section_chunks" ("content_hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "section_embeddings_hnsw" ON "mdark"."section_embeddings" USING hnsw ("embedding" halfvec_cosine_ops) WITH (m=16, ef_construction=64);
