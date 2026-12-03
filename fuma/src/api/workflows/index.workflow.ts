import { WorkflowEntrypoint, WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { indexRunSections } from "@repo/source/search";
import type { Env, SyncParams } from "@/worker";
import { createSourceDB } from "@/lib/db/db";

export class IndexWorkflow extends WorkflowEntrypoint<Env, SyncParams> {
  async run(event: WorkflowEvent<SyncParams>, step: WorkflowStep) {
    const runId = event.payload.runId;
    const db = createSourceDB(this.env)

    // Sections are content-addressed and PGroonga maintains its index inline,
    // so this step only parses revisions no earlier run has seen.
    return await step.do('index-pg-sections', {
      retries: {
        limit: 5,
        backoff: 'constant',
        delay: '10 seconds',
      },
      timeout: '1 hour',
    }, () => indexRunSections(db, runId))
  }
}
