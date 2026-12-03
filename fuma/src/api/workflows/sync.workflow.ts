import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers'
import { NonRetryableError } from 'cloudflare:workflows'
import { SourceSyncError, SourceWriteRepo, syncDatasource, type SyncResult } from '@repo/source/sync'
import { createDatasources, createDevDatasource } from '@/datasource'
import type { Env, SyncParams } from '@/worker'
import { createSourceDB } from '@/lib/db/db'
import { pruneCutoff, SyncRunRepo } from "@repo/source/sync";

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const cause = (error as Error & { cause?: unknown }).cause
  return cause instanceof Error ? `${error.message}: ${cause.message}` : error.message
}

async function stopOnSyncError<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof SourceSyncError) throw new NonRetryableError(error.message)
    throw error
  }
}

export class SourceSyncWorkflow extends WorkflowEntrypoint<Env, SyncParams> {
  async run(event: WorkflowEvent<SyncParams>, step: WorkflowStep) {
    const runId = event.payload.runId
    const db = createSourceDB(this.env)
    const repo = new SourceWriteRepo(db)
    const runRepo = new SyncRunRepo(db)
    const ds = this.env.NODE_ENV === 'production' ? createDatasources(this.env) : createDevDatasource(this.env)

    try {
      const start = await step.do('start-run', () => stopOnSyncError(async () => {
        const run = await runRepo.getRun(runId)
        const slugs = ds.map((source) => source.id)
        if (!run || JSON.stringify(run.datasourceIds) !== JSON.stringify(slugs)) {
          throw new SourceSyncError('The configured datasource set changed after the run was queued.')
        }
        const baseRunId = run.baseRunId ?? null
        if (run.status === 'succeeded' || run.status === 'unchanged') {
          return { status: 'succeeded' as const, baseRunId }
        }
        if (run.status === 'queued') await runRepo.startRun(runId)
        else if (run.status !== 'running') throw new SourceSyncError(`Sync run ${runId} cannot be started.`)
        return { status: 'running' as const, baseRunId }
      }))
      if (start.status === 'succeeded') return { runId, status: start.status }
      const results: SyncResult[] = []
      for (const [sortOrder, source] of ds.entries()) {
        const result = await step.do(`sync-${source.id}`, {
          retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' },
          timeout: '30 minutes',
        }, () => stopOnSyncError(async () => syncDatasource(repo, runId, source, { sortOrder, baseRunId: start.baseRunId })))
        results.push(result)
      }

      // 与 base run 完全一致时，这个 run 不写任何 refs：head 保持不动，
      // 站点继续读取上一个 run 的内容，本次运行只留下一条 run 记录。
      if (!results.some((result) => result.changed)) {
        await step.do('complete-unchanged-run', () => runRepo.completeUnchangedRun(runId))
        return { runId, status: 'unchanged', pages: 0, changed: false }
      }

      // 一个 run 必须持有完整 manifest：未变化的 datasource 从 base run 链接过来，
      // 只写一条 link，不复制行。
      await step.do('link-unchanged-datasources', () => stopOnSyncError(async () => {
        if (start.baseRunId == null) return
        for (const [sortOrder, result] of results.entries()) {
          if (result.changed) continue
          await repo.linkDatasourceFromRun(start.baseRunId, runId, result.slug, sortOrder)
        }
      }))

      // 内容同步完成即提交：head 前进，全站开始提供这个 run 的内容。
      // 搜索索引随后追平，因此中间态是「内容已上线、索引里还是旧的部分」，可以接受。
      await step.do('trigger-index-workflow', async () => {
        const slot = await runRepo.getIndexSlot(`mdark-algolia-${this.env.NODE_ENV}`)
        await runRepo.publishRun(runId, slot)
        await this.env.INDEX_WORKFLOW.create({
          id: `index-sync-run-${this.env.NODE_ENV}-${runId}`,
          params: { runId }
        })
      })

      // 清理是尽力而为：内容已经发布，清理失败不应把 run 标记为失败。
      await step.do('prune-old-runs', async () => {
        try {
          await runRepo.pruneRunsBefore(pruneCutoff())
        } catch (error) {
          console.error('prune-old-runs failed', error)
        }
      })
      return { runId, status: 'succeeded', pages: results.reduce((count, result) => count + result.pages, 0), changed: true }
    } catch (error) {
      // Workflow 实例失败不会回写数据库；兜底标记 failed，避免 run 永久停在 running。
      const message = describeError(error)
      console.error(`Sync workflow failed for run ${runId}: ${message}`)
      try {
        await runRepo.failRun(runId, message)
      } catch (markError) {
        console.error(`Failed to mark sync run ${runId} as failed`, markError)
      }
      throw error
    }
  }
}
