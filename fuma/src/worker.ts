import handler from "@tanstack/react-start/server-entry";
import { pruneCutoff, SyncRunRepo } from "@repo/source";
import { createSourceDB } from "./lib/db/db";
import { createDatasources, createDevDatasource } from "./datasource";

export default {
  fetch: handler.fetch,
  async scheduled(_controller: ScheduledController, env: Env) {
    const repo = new SyncRunRepo(createSourceDB(env));
    // Prune first so a failed prune never blocks the new run; it also keeps
    // cleanup working when no sync workflow runs.
    try {
      const pruned = await repo.pruneRunsBefore(pruneCutoff());
      console.log("Scheduled prune finished", pruned);
    } catch (error) {
      console.error("Scheduled prune failed", error);
    }
    const ds = env.NODE_ENV === "production" ? createDatasources(env) : createDevDatasource(env);
    const run = await repo.createRun(ds.map((source) => source.id));
    const workflowId = `sync-${env.NODE_ENV}-${run.id}`;
    try {
      await env.SYNC_WORKFLOW.create({ id: workflowId, params: { runId: run.id } });
    } catch (error) {
      await repo.failRun(run.id, error);
      throw error;
    }
    console.log("Scheduled sync queued", { runId: run.id, workflowId });
  },
};
export { SourceSyncWorkflow } from "./api/workflows/sync.workflow.ts";
export { IndexWorkflow } from "./api/workflows/index.workflow.ts";

export type SyncParams = { runId: number };
interface ENV {
  HYPERDRIVE: Hyperdrive;
  NODE_ENV: string;
  SYNC_WORKFLOW: Workflow<{ runId: number }>;
  INDEX_WORKFLOW: Workflow<{ runId: number }>;
  SYNC_TOKEN?: string;
  GITHUB_TOKEN?: string;
  CHAT_BASE_URL?: string;
  CHAT_API_KEY?: string;
  CHAT_MODEL?: string;
  EMBEDDING_BASE_URL?: string;
  EMBEDDING_API_KEY?: string;
  EMBEDDING_MODEL?: string;
  RERANK_BASE_URL?: string;
  RERANK_API_KEY?: string;
  RERANK_MODEL?: string;
  CHAT_METRICS?: AnalyticsEngineDataset;
  BASE_URL: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
}
declare global {
  namespace Cloudflare {
    interface Env extends ENV {}
  }
}
export type Env = ENV;
