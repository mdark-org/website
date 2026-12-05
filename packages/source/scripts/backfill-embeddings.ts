import { readFileSync } from 'node:fs'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import {
  chunkRunSections,
  embedMissingChunks,
  embeddingSpace,
  type EmbeddingConfig,
} from '../src/search/index.ts'
import { asSourceDb } from '../src/db/index.ts'
import { relations } from '../src/db/schema/pg/index.ts'
import { SOURCE_HEAD_ID } from '../src/db/syncrun.repo.ts'

const USAGE = `usage: pnpm dlx tsx packages/source/scripts/backfill-embeddings.ts [options]

  --env=<path>     env file, default fuma/.env
  --model=<id>     embedding model, overrides EMBEDDING_MODEL
  --batch=<n>      inputs per request
  --dry-run        report pending work, write no vectors`

/**
 * One-off backfill: chunk the head run's revisions, then embed every chunk text
 * with no vector in the current space. Both steps are convergent, so a failed
 * run is rerun, not repaired.
 */
async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE)
    return
  }
  const option = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
  const envPath = option('env') ?? 'fuma/.env'
  const dryRun = args.includes('--dry-run')

  const env = Object.fromEntries(
    readFileSync(envPath, 'utf8').split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => {
        const index = line.indexOf('=')
        return [line.slice(0, index), line.slice(index + 1).replace(/^['"]|['"]$/g, '')]
      }),
  ) as Record<string, string>

  const config: EmbeddingConfig = {
    baseUrl: env.EMBEDDING_BASE_URL ?? '',
    apiKey: env.EMBEDDING_API_KEY ?? '',
    model: option('model') ?? env.EMBEDDING_MODEL ?? '',
  }
  for (const name of ['EMBEDDING_BASE_URL', 'EMBEDDING_API_KEY'] as const) {
    if (!env[name]) throw new Error(`Missing ${name} in ${envPath}`)
  }
  if (!config.model) throw new Error('Missing EMBEDDING_MODEL; pass --model=<id>')
  const batchSize = Number(option('batch')) || undefined

  // The local Hyperdrive string is a direct connection; the pooled URL is slower.
  const databaseUrl = env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ?? env.DATABASE_URL
  if (!databaseUrl) throw new Error(`No DATABASE_URL in ${envPath}`)

  const client = postgres(databaseUrl, { max: 1, fetch_types: false })
  const db = asSourceDb(drizzle({ client, relations, logger: false }))

  try {
    const [head] = await client<{ sync_run_id: number | null }[]>`
      select sync_run_id from mdark.source_heads where id = ${SOURCE_HEAD_ID}`
    if (!head?.sync_run_id) throw new Error('No published head run')
    const runId = head.sync_run_id
    console.log(`head run ${runId}, space ${embeddingSpace(config.model)}${dryRun ? ', dry run' : ''}`)

    const chunks = await chunkRunSections(db, runId)
    console.log(`chunks: ${chunks.chunks} written over ${chunks.revisions} revisions`)

    const embedded = await embedMissingChunks(db, runId, config, {
      dryRun,
      batchSize,
      onProgress: (done, total) => console.log(`  embedded ${done}/${total}`),
    })
    console.log(`embeddings: ${embedded.inserted} inserted, ${embedded.pending} pending`)

    const [stats] = await client<{ chunks: number; embeddings: number }[]>`
      select
        (select count(distinct c.content_hash) from mdark.section_chunks c
          join mdark.page_ref r on r.revision_id = c.revision_id
          where r.sync_run_id = ${runId})::int as chunks,
        (select count(*) from mdark.section_embeddings e
          where e.model = ${embeddingSpace(config.model)})::int as embeddings`
    console.log(`head run texts ${stats!.chunks}, vectors in space ${stats!.embeddings}`)
  } finally {
    await client.end()
  }
}

await main()
