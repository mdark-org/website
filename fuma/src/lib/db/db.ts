import { env } from "cloudflare:workers";
import { createDB as createSourceDatabase, createPgClient } from "@repo/source";
import { drizzle as drizzlePg } from "drizzle-orm/postgres-js";
import * as pg from "./pg";

export type RuntimeDbEnv = {
  HYPERDRIVE?: Hyperdrive;
};

export const createDB = (binding?: Hyperdrive) => {
  const hd = binding ?? env.HYPERDRIVE;
  return drizzlePg({
    client: createPgClient(hd.connectionString),
    relations: pg.relations,
    logger: false,
  });
};

export function createSourceDB(runtimeEnv: RuntimeDbEnv = env) {
  if (!runtimeEnv.HYPERDRIVE) {
    throw new Error("Missing HYPERDRIVE binding");
  }
  return createSourceDatabase(runtimeEnv.HYPERDRIVE);
}

export type DB = ReturnType<typeof createDB>;
