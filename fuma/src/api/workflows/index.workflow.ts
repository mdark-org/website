import { WorkflowEntrypoint, WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { chunkRunSections, embedMissingChunks, indexRunSections } from "@repo/source/search";
import type { Env, SyncParams } from "@/worker";
import { createSourceDB } from "@/lib/db/db";

export class IndexWorkflow extends WorkflowEntrypoint<Env, SyncParams> {
  async run(event: WorkflowEvent<SyncParams>, step: WorkflowStep) {
    const runId = event.payload.runId;
    const db = createSourceDB(this.env)

    // Sections are content-addressed and PGroonga maintains its index inline,
    // so this step only parses revisions no earlier run has seen. Chunks then
    // derive from those sections at the current chunker version.
    const sections = await step.do('index-pg-sections', {
      retries: {
        limit: 5,
        backoff: 'constant',
        delay: '10 seconds',
      },
      timeout: '1 hour',
    }, () => indexRunSections(db, runId))

    const chunks = await step.do('chunk-pg-sections', {
      retries: {
        limit: 5,
        backoff: 'constant',
        delay: '10 seconds',
      },
      timeout: '1 hour',
    }, () => chunkRunSections(db, runId))

    const embeddingConfig = {
      baseUrl: this.env.EMBEDDING_BASE_URL ?? "",
      apiKey: this.env.EMBEDDING_API_KEY ?? "",
      model: this.env.EMBEDDING_MODEL ?? "",
    };
    const embeddings =
      embeddingConfig.baseUrl && embeddingConfig.apiKey && embeddingConfig.model
        ? await step.do('embed-pg-chunks', {
            retries: {
              limit: 5,
              backoff: 'constant',
              delay: '10 seconds',
            },
            timeout: '1 hour',
          }, () => embedMissingChunks(db, runId, embeddingConfig))
        : { pending: 0, inserted: 0, dryRun: false, skipped: true };

    return { sections, chunks, embeddings }
  }
}
