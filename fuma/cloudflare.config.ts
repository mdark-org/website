import { bindings, defineConfig, defineWorker, exports as workerExports, triggers } from "cf/config";

export default defineConfig(({ mode, isPreview }) => {
  console.log(`build ctx: mode:${mode}, preview:${isPreview}`);
  const isProd = !isPreview && mode === "production";
  const name = isProd ? "mdark" : "mdark-dev";
  return {
    worker: defineWorker({
      domains: isProd ? ["prod.mdark.org", "mdark.org"] : ["preview.mdark.org"],
      workersDev: !isProd,
      previewUrls: true,
      name: name,
      entrypoint: "./src/worker.ts",
      triggers: isProd ? [triggers.scheduled({ schedule: "7 * * * *" })] : [],
      // Workers Free plan caps CPU at 10ms and rejects custom limits.
      compatibilityDate: "2026-09-30",
      compatibilityFlags: ["nodejs_compat"],
      assets: { notFoundHandling: "none" },
      cache: { enabled: true },
      placement: { mode: "smart" },
      observability: {
        enabled: true,
        logs: {
          enabled: true,
          invocationLogs: true,
          persist: true,
          headSamplingRate: 1,
        },
        headSamplingRate: 1,
      },
      exports: {
        // 两个 workflow 都串行：sync 串行保证 base→head 链式推进；
        // 索引串行保证同一时刻只有一个 run 在推进同一个索引的 manifest。
        SourceSyncWorkflow: workerExports.workflow({
          name: `${name}-sync`,
          concurrency: { limit: 1 },
        }),
        IndexWorkflow: workerExports.workflow({
          name: `${name}-search-indexer`,
          concurrency: { limit: 1 },
        }),
      },
      env: {
        HYPERDRIVE: bindings.hyperdrive({
          id: isProd
            ? "1a93ae832a84450bb76f3f979f78a697"
            : "e5b3c3089ab743819971505e42693d1d",
          ...(process.env.DATABASE_URL ? { dev: { connectionString: process.env.DATABASE_URL } } : {}),
        }),
        ...(isProd
          ? {
              // Dedicated cached Hyperdrive pool for public read-only content (SourceReadRepo).
              // Auth, comments, rate-limits, and sync workflows continue using uncached HYPERDRIVE.
              HYPERDRIVE_CACHE: bindings.hyperdrive({
                id: "4e004f82d21c4567ba0cd67bd80f61c0",
              }),
            }
          : {}),
        SYNC_WORKFLOW: bindings.workflow({
          name: `${name}-sync`,
          worker: `${name}`,
          exportName: "SourceSyncWorkflow",
        }),
        INDEX_WORKFLOW: bindings.workflow({
          name: `${name}-search-indexer`,
          worker: `${name}`,
          exportName: "IndexWorkflow",
        }),
        ASSETS: bindings.assets(),
        NODE_ENV: bindings.text(mode ?? "development"),
        IMAGES: bindings.images(),
        CHAT_METRICS: bindings.analyticsEngineDataset({
          name: isProd ? "mdark_chat_metrics" : "mdark_chat_metrics_dev",
        }),
        // preview deploy 会忽略 secret
        SYNC_TOKEN: bindings.secret(),
        GITHUB_TOKEN: bindings.secret(),
        CHAT_BASE_URL: bindings.text(`https://amr-link.open-design.ai/v1`),
        CHAT_API_KEY: bindings.secret(),
        CHAT_MODEL: bindings.text(`deepseek-v4.1-flash`),
        EMBEDDING_BASE_URL: bindings.text(`https://api.siliconflow.cn/v1`),
        EMBEDDING_API_KEY: bindings.secret(),
        EMBEDDING_MODEL: bindings.text(`Qwen/Qwen3-Embedding-4B`),
        RERANK_BASE_URL: bindings.text(`https://api.siliconflow.cn/v1`),
        RERANK_MODEL: bindings.text(`Qwen/Qwen3-Reranker-4B`),
        BETTER_AUTH_SECRET: bindings.secret(),
        NEXT_PUBLIC_GAID: bindings.text(`G-ZJPDQWZKDS`),
        BASE_URL: bindings.text(
          isProd
            ? `https://mdark.org`
            : mode === "production"
              ? "https://preview.mdark.org"
              : `http://localhost:3000`,
        ),
        GOOGLE_CLIENT_ID: bindings.secret(),
        GOOGLE_CLIENT_SECRET: bindings.secret(),
      },
    }),
  };
});
