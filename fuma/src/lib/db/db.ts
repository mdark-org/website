import { env } from "cloudflare:workers";
import { createDB as createSourceDatabase, createPgClient } from "@repo/source";
import { drizzle as drizzlePg } from "drizzle-orm/postgres-js";
import * as pg from "./pg";

export type RuntimeDbEnv = {
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_CACHE?: Hyperdrive;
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

export function createSourceReadDB(runtimeEnv: RuntimeDbEnv = env) {
  const binding = runtimeEnv.HYPERDRIVE_CACHE ?? runtimeEnv.HYPERDRIVE;
  if (!binding) {
    throw new Error("Missing HYPERDRIVE binding");
  }
  return createSourceDatabase(binding);
}

export type DB = ReturnType<typeof createDB>;
