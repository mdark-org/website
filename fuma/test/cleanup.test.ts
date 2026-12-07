import { describe, expect, test } from "vitest";
import { SyncRunRepo, type SourceDatabase } from "@repo/source";
import { chatRateLimits, sessions, verifications } from "@/lib/db/pg";
import {
  cleanupRuntimeTables,
  runScheduledMaintenance,
  shouldRunDeepCleanup,
  type CleanupDb,
} from "@/lib/db/cleanup";

describe("shouldRunDeepCleanup", () => {
  test("triggers only during the 19:00 UTC (03:00 CST) window", () => {
    expect(shouldRunDeepCleanup(new Date("2026-12-07T19:07:00.000Z"))).toBe(true);
    expect(shouldRunDeepCleanup(new Date("2026-12-07T18:07:00.000Z"))).toBe(false);
    expect(shouldRunDeepCleanup(new Date("2026-12-07T20:07:00.000Z"))).toBe(false);
  });
});

describe("cleanupRuntimeTables", () => {
  test("deletes expired chat_rate_limits, sessions, and verifications in batches", async () => {
    const selectedFrom: unknown[] = [];
    const deletedFrom: unknown[] = [];
    const limits: number[] = [];
    let rateBatch = 0;

    const db = {
      select: () => ({
        from: (tbl: unknown) => {
          selectedFrom.push(tbl);
          return {
            where: () => ({
              limit: async (limit: number) => {
                limits.push(limit);
                if (tbl === chatRateLimits) {
                  rateBatch += 1;
                  return rateBatch === 1 ? [{ key: "ip:1" }, { key: "ip:2" }] : [{ key: "ip:3" }];
                }
                if (tbl === sessions) {
                  return [{ id: "sess-1" }];
                }
                return [];
              },
            }),
          };
        },
      }),
      delete: (tbl: unknown) => ({
        where: async () => {
          deletedFrom.push(tbl);
        },
      }),
    };

    const now = new Date("2026-12-07T19:07:00.000Z");
    const res = await cleanupRuntimeTables(db as unknown as CleanupDb, {
      now,
      rateLimitRetentionDays: 2,
      batchSize: 2,
    });

    expect(res).toEqual({
      chatRateLimits: 3,
      sessions: 1,
      verifications: 0,
    });
    expect(selectedFrom).toEqual([chatRateLimits, chatRateLimits, sessions, verifications]);
    expect(deletedFrom).toEqual([chatRateLimits, chatRateLimits, sessions]);
    expect(limits).toEqual([2, 2, 2, 2]);
  });
});

describe("SyncRunRepo cleanup & orphan sweeping", () => {
  test("pruneOrphans skips all deletes when an active run exists", async () => {
    const tables = {
      syncRun: { id: "syncRun.id", status: "syncRun.status" },
    };
    let deleteCalls = 0;

    const stubDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ id: 99 }],
          }),
        }),
      }),
      delete: () => {
        deleteCalls += 1;
        return { where: async () => [] };
      },
    };

    const repo = new SyncRunRepo({ db: stubDb, tables } as unknown as SourceDatabase);
    const result = await repo.pruneOrphans();

    expect(result).toEqual({
      skipped: true,
      revisions: 0,
      sections: 0,
      chunks: 0,
      bodies: 0,
      embeddings: 0,
    });
    expect(deleteCalls).toBe(0);
  });

  test("pruneOrphans sweeps revisions, sections, chunks, bodies, and embeddings in batches", async () => {
    const tables = {
      syncRun: { id: "syncRun.id", status: "syncRun.status" },
      pageRef: { revisionId: "pageRef.revisionId" },
      pageRevision: { revisionId: "pageRevision.revisionId", contentHash: "pageRevision.contentHash" },
      pageSection: { id: "pageSection.id", revisionId: "pageSection.revisionId" },
      sectionChunk: { id: "sectionChunk.id", revisionId: "sectionChunk.revisionId", chunkerVersion: "sectionChunk.chunkerVersion", contentHash: "sectionChunk.contentHash" },
      pageContent: { hash: "pageContent.hash" },
      sectionEmbedding: { contentHash: "sectionEmbedding.contentHash", model: "sectionEmbedding.model", createdAt: "sectionEmbedding.createdAt" },
    };

    const deletedTables: unknown[] = [];
    let revBatch = 0;
    let embBatch = 0;

    const stubDb = {
      select: () => ({
        from: (tbl: unknown) => ({
          where: () => ({
            limit: async () => {
              if (tbl === tables.syncRun) return [];
              if (tbl === tables.pageRevision) {
                revBatch += 1;
                return revBatch === 1
                  ? [{ revisionId: "r1" }, { revisionId: "r2" }]
                  : [{ revisionId: "r3" }];
              }
              if (tbl === tables.pageSection) return [{ id: 1 }];
              if (tbl === tables.sectionChunk) return [{ id: 10 }];
              if (tbl === tables.pageContent) return [{ hash: "h1" }];
              if (tbl === tables.sectionEmbedding) {
                embBatch += 1;
                return embBatch === 1 ? [{ contentHash: "c1", model: "m" }] : [];
              }
              return [];
            },
          }),
        }),
      }),
      delete: (tbl: unknown) => ({
        where: async () => {
          deletedTables.push(tbl);
        },
      }),
    };

    const repo = new SyncRunRepo({ db: stubDb, tables } as unknown as SourceDatabase);
    const result = await repo.pruneOrphans({
      embeddingCutoff: new Date("2026-11-30T19:07:00.000Z"),
      currentChunkerVersion: 2,
      batchSize: 2,
    });

    expect(result).toEqual({
      skipped: false,
      revisions: 3,
      sections: 1,
      chunks: 1,
      bodies: 1,
      embeddings: 1,
    });
    expect(deletedTables).toEqual([
      tables.pageRevision,
      tables.pageRevision,
      tables.pageSection,
      tables.sectionChunk,
      tables.pageContent,
      tables.sectionEmbedding,
    ]);
  });

  test("pruneRunsBefore protects head + latest succeeded runs and cleans orphaned chunks/sections/revisions", async () => {
    type RunRow = { id: number; status: string; finishedAt: Date | null; createdAt: Date; error: string | null };
    type RefRow = { syncRunId: number; revisionId: string };

    const state = {
      headRunId: 5,
      runs: [
        { id: 1, status: "succeeded", finishedAt: new Date("2026-11-20T00:00:00Z"), createdAt: new Date("2026-11-20T00:00:00Z"), error: null },
        { id: 2, status: "failed", finishedAt: new Date("2026-12-05T00:00:00Z"), createdAt: new Date("2026-12-05T00:00:00Z"), error: "err" },
        { id: 3, status: "unchanged", finishedAt: new Date("2026-12-05T00:00:00Z"), createdAt: new Date("2026-12-05T00:00:00Z"), error: null },
        // Older than 7d succeeded, but among latest 2 succeeded runs -> protected!
        { id: 4, status: "succeeded", finishedAt: new Date("2026-11-25T00:00:00Z"), createdAt: new Date("2026-11-25T00:00:00Z"), error: null },
        { id: 5, status: "succeeded", finishedAt: new Date("2026-12-07T00:00:00Z"), createdAt: new Date("2026-12-07T00:00:00Z"), error: null },
      ] as RunRow[],
      refs: [
        { syncRunId: 1, revisionId: "rev-dead" },
        { syncRunId: 1, revisionId: "rev-shared" },
        { syncRunId: 2, revisionId: "rev-failed-only" },
        { syncRunId: 5, revisionId: "rev-shared" },
      ] as RefRow[],
      datasources: [{ syncRunId: 1 }, { syncRunId: 2 }, { syncRunId: 5 }],
      revisions: [{ revisionId: "rev-dead" }, { revisionId: "rev-shared" }, { revisionId: "rev-failed-only" }],
      sections: [
        { id: 1, revisionId: "rev-dead" },
        { id: 2, revisionId: "rev-dead" },
        { id: 3, revisionId: "rev-shared" },
        { id: 4, revisionId: "rev-failed-only" },
      ],
      chunks: [
        { id: 11, revisionId: "rev-dead" },
        { id: 12, revisionId: "rev-shared" },
        { id: 13, revisionId: "rev-failed-only" },
      ],
    };

    const deletedRunIds = [1, 2, 3];
    const orphanRevs = ["rev-dead", "rev-failed-only"];

    const tables = {
      sourceHeads: { id: "sourceHeads.id", syncRunId: "sourceHeads.syncRunId" },
      syncRun: { id: "syncRun.id", status: "syncRun.status", finishedAt: "syncRun.finishedAt", createdAt: "syncRun.createdAt" },
      pageRef: { syncRunId: "pageRef.syncRunId", revisionId: "pageRef.revisionId" },
      datasource: { syncRunId: "datasource.syncRunId" },
      pageRevision: { revisionId: "pageRevision.revisionId" },
      pageSection: { id: "pageSection.id", revisionId: "pageSection.revisionId" },
      sectionChunk: { id: "sectionChunk.id", revisionId: "sectionChunk.revisionId" },
    };

    const makeTx = () => ({
      selectDistinct: () => ({
        from: (tbl: unknown) => ({
          where: async () => {
            if (tbl === tables.pageRef) {
              const hasDeletedRefs = state.refs.some((r) => deletedRunIds.includes(r.syncRunId));
              if (hasDeletedRefs) {
                return [...new Set(state.refs.filter((r) => deletedRunIds.includes(r.syncRunId)).map((r) => r.revisionId))]
                  .map((revisionId) => ({ revisionId }));
              }
              return state.refs
                .filter((r) => ["rev-dead", "rev-shared", "rev-failed-only"].includes(r.revisionId))
                .map((r) => ({ revisionId: r.revisionId }));
            }
            return [];
          },
        }),
      }),
      delete: (tbl: unknown) => ({
        where: () => {
          const applyDelete = () => {
            if (tbl === tables.pageRef) {
              state.refs = state.refs.filter((r) => !deletedRunIds.includes(r.syncRunId));
              return [];
            }
            if (tbl === tables.datasource) {
              state.datasources = state.datasources.filter((d) => !deletedRunIds.includes(d.syncRunId));
              return [];
            }
            if (tbl === tables.syncRun) {
              state.runs = state.runs.filter((r) => !deletedRunIds.includes(r.id));
              return [];
            }
            if (tbl === tables.sectionChunk) {
              const removed = state.chunks.filter((c) => orphanRevs.includes(c.revisionId));
              state.chunks = state.chunks.filter((c) => !orphanRevs.includes(c.revisionId));
              return removed.map((c) => ({ id: c.id }));
            }
            if (tbl === tables.pageSection) {
              const removed = state.sections.filter((s) => orphanRevs.includes(s.revisionId));
              state.sections = state.sections.filter((s) => !orphanRevs.includes(s.revisionId));
              return removed.map((s) => ({ id: s.id }));
            }
            if (tbl === tables.pageRevision) {
              state.revisions = state.revisions.filter((v) => !orphanRevs.includes(v.revisionId));
              return [];
            }
            return [];
          };
          const resultPromise = Promise.resolve().then(applyDelete);
          return Object.assign(resultPromise, {
            returning: () => resultPromise,
          });
        },
      }),
    });

    let selectCount = 0;
    const stubDb = {
      select: () => ({
        from: (tbl: unknown) => ({
          where: () => {
            if (tbl === tables.sourceHeads) {
              return { limit: async () => [{ id: "current", syncRunId: state.headRunId }] };
            }
            if (tbl === tables.syncRun) {
              selectCount += 1;
              if (selectCount === 1) {
                return {
                  orderBy: () => ({
                    limit: async () => [{ id: 5 }, { id: 4 }],
                  }),
                };
              }
              if (selectCount === 2) {
                return Promise.resolve([{ id: 1 }]);
              }
              return Promise.resolve([{ id: 2 }, { id: 3 }]);
            }
            return Promise.resolve([]);
          },
        }),
      }),
      transaction: async <T>(fn: (tx: ReturnType<typeof makeTx>) => Promise<T>) => fn(makeTx()),
    };

    const repo = new SyncRunRepo({ db: stubDb, tables } as unknown as SourceDatabase);
    const result = await repo.pruneRunsBefore(new Date("2026-11-30T00:00:00Z"), {
      transientCutoff: new Date("2026-12-06T00:00:00Z"),
      keepSucceededRuns: 2,
    });

    expect(result).toEqual({
      runs: 3,
      revisions: 2,
      sections: 3,
      chunks: 2,
      bodies: 0,
    });
    expect(state.runs.map((r) => r.id)).toEqual([4, 5]);
    expect(state.revisions.map((r) => r.revisionId)).toEqual(["rev-shared"]);
    expect(state.chunks.map((c) => c.revisionId)).toEqual(["rev-shared"]);
  });

  test("runScheduledMaintenance isolates errors and skips deep cleanup outside off-peak window", async () => {
    const tables = {
      sourceHeads: { id: "sourceHeads.id", syncRunId: "sourceHeads.syncRunId" },
      syncRun: { id: "syncRun.id", status: "syncRun.status", finishedAt: "syncRun.finishedAt", createdAt: "syncRun.createdAt" },
      pageRef: { revisionId: "pageRef.revisionId" },
      pageRevision: { revisionId: "pageRevision.revisionId", contentHash: "pageRevision.contentHash" },
      pageSection: { id: "pageSection.id", revisionId: "pageSection.revisionId" },
      sectionChunk: { id: "sectionChunk.id", revisionId: "sectionChunk.revisionId", chunkerVersion: "sectionChunk.chunkerVersion", contentHash: "sectionChunk.contentHash" },
      pageContent: { hash: "pageContent.hash" },
      sectionEmbedding: { contentHash: "sectionEmbedding.contentHash", model: "sectionEmbedding.model", createdAt: "sectionEmbedding.createdAt" },
    };

    const selectedTables: unknown[] = [];
    const stubDb = {
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [{ id: 7 }],
          }),
        }),
      }),
      select: () => ({
        from: (tbl: unknown) => {
          selectedTables.push(tbl);
          return {
            where: () =>
              Object.assign(Promise.resolve([]), {
                limit: async () => [],
                orderBy: () => ({ limit: async () => [] }),
              }),
          };
        },
      }),
      delete: () => ({ where: async () => [] }),
    };

    const hourly = await runScheduledMaintenance(
      { db: stubDb, tables } as unknown as SourceDatabase,
      { now: new Date("2026-12-07T10:07:00.000Z") },
    );
    expect(hourly.recoveredRuns).toBe(1);
    expect(hourly.prunedRuns).toEqual({ runs: 0, revisions: 0, sections: 0, chunks: 0, bodies: 0 });
    expect(hourly.orphans).toBeNull();
    expect(hourly.runtime).toBeNull();
    expect(selectedTables).not.toContain(chatRateLimits);

    const deep = await runScheduledMaintenance(
      { db: stubDb, tables } as unknown as SourceDatabase,
      { now: new Date("2026-12-07T19:07:00.000Z") },
    );
    expect(deep.orphans).toEqual({
      skipped: false,
      revisions: 0,
      sections: 0,
      chunks: 0,
      bodies: 0,
      embeddings: 0,
    });
    expect(deep.runtime).toEqual({ chatRateLimits: 0, sessions: 0, verifications: 0 });
    expect(selectedTables).toContain(chatRateLimits);
    expect(selectedTables).toContain(sessions);
    expect(selectedTables).toContain(verifications);
  });
});
