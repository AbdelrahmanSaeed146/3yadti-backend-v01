import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "./schema.js";

export type PgPoolOptions = {
  runtimeRole?: string;
};

export function createPgPool(databaseUrl: string, options: PgPoolOptions = {}) {
  return new Pool({
    connectionString: databaseUrl,
    ...(options.runtimeRole ? { options: `-c role=${options.runtimeRole}` } : {}),
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export function createDb(databaseUrl: string, options: PgPoolOptions = {}) {
  const pool = createPgPool(databaseUrl, options);
  const db = drizzle(pool, { schema });

  return { db, pool };
}

export type Db = ReturnType<typeof createDb>["db"];
