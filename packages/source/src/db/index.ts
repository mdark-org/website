import { drizzle as drizzlePg } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as pg from "./schema/pg";

export interface SourceDatabase {
  db: pg.DB;
  tables: typeof pg.schema;
}

export type SourceDbInput = SourceDatabase | pg.DB;

export function asSourceDb(input: SourceDbInput): SourceDatabase {
  if ("tables" in input) return input;
  return { db: input, tables: pg.schema };
}

export function createPgClient(connectionString: string) {
  return postgres(connectionString, {
    max: 5,
    fetch_types: false,
    connection: {
      application_name: "Cloudflare Hyperdrive",
    },
  });
}

export function createDB(target: string | { connectionString: string }): SourceDatabase {
  const connectionString = typeof target === "string" ? target : target.connectionString;
  return {
    db: drizzlePg({ client: createPgClient(connectionString), relations: pg.relations, logger: false }),
    tables: pg.schema,
  };
}
