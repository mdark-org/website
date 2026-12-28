import handler from "@tanstack/react-start/server-entry";
import { SyncRunRepo } from "@repo/source";
import { createSourceDB } from "./lib/db/db";
import { runScheduledMaintenance } from "./lib/db/cleanup";
import { withPublicCacheHeaders } from "./lib/cache";
import { createDatasources, createDevDatasource } from "./datasource";

export default {
  async fetch(request: Request) {
    const response = await handler.fetch(request);
    return withPublicCacheHeaders(request, response);
  },
  async scheduled(_controller: ScheduledController, env: Env) {
    const db = createSourceDB(env);
    const repo = new SyncRunRepo(db);
    // Run maintenance first so stale runs are recovered and expired rows are
    // pruned before queuing the next sync; errors stay isolated inside.
    const maintenance = await runScheduledMaintenance(db);
    console.log("Scheduled maintenance finished", maintenance);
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
  HYPERDRIVE_CACHE?: Hyperdrive;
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
