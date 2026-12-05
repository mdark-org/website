import { afterEach, describe, expect, test } from "vitest";
import type { SourceDbInput } from "@repo/source";
import { embedMissingChunks } from "@repo/source/search";

function createFakeSourceDb(pendingRows: { contentHash: string; content: string }[]) {
  const insertedBatches: number[] = [];

  const db = {
    select() {
      return {
        from() {
          return this;
        },
        where() {
          return this;
        },
      };
    },
    selectDistinct() {
      return {
        from() {
          return this;
        },
        innerJoin() {
          return this;
        },
        where: async () => pendingRows,
      };
    },
    insert() {
      return {
        values(batch: unknown[]) {
          insertedBatches.push(batch.length);
          return {
            onConflictDoNothing() {
              return {
                returning: async () => batch.map((_, idx) => ({ contentHash: `h_${idx}` })),
              };
            },
          };
        },
      };
    },
  };

  return {
    sourceDb: { db, tables: {} } as unknown as SourceDbInput,
    insertedBatches,
  };
}

describe("embedMissingChunks", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("commits embeddings incrementally in 100-chunk checkpoint groups", async () => {
    const pending = Array.from({ length: 125 }, (_, i) => ({
      contentHash: `hash_${i}`,
      content: `chunk content ${i}`,
    }));
    const { sourceDb, insertedBatches } = createFakeSourceDb(pending);
    let fetchCalls = 0;

    globalThis.fetch = (async (_input, init) => {
      fetchCalls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
      // Fail permanently on the 2nd checkpoint group after the first 100 chunks are already persisted!
      if (fetchCalls >= 6) {
        return new Response("upstream timeout", { status: 500 });
      }
      const vec = Array.from({ length: 2560 }, () => 0.01);
      return new Response(
        JSON.stringify({
          data: body.input.map(() => ({ embedding: vec })),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    await expect(
      embedMissingChunks(sourceDb, 909, {
        baseUrl: "https://api.siliconflow.cn/v1",
        apiKey: "test",
        model: "Qwen/Qwen3-Embedding-4B",
      }),
    ).rejects.toThrow("Embedding API 500");

    // 100 chunks from checkpoint group 1 were inserted in 4 x 25 batches BEFORE group 2 failed.
    expect(insertedBatches).toEqual([25, 25, 25, 25]);
  }, 15000);
});
