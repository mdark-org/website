-- Weighted search needs a single text[] expression index; a multi-column text
-- index cannot serve `ARRAY[cols] &@ pgroonga_condition(...)` and is never used.
DROP INDEX IF EXISTS "mdark"."page_sections_pgroonga";--> statement-breakpoint
CREATE INDEX "page_sections_pgroonga" ON "mdark"."page_sections" USING pgroonga ((ARRAY[page_title, heading_title, content]) pgroonga_text_array_full_text_search_ops_v2) WITH (normalizers='NormalizerAuto');
