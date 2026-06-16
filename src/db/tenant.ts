import { sql } from "drizzle-orm";

import type { Db } from "./client.js";

export type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function runWithTenant<T>(db: Db, tenantId: string, operation: (tx: DbTransaction) => Promise<T>) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.tenant_id', ${tenantId}, true)`);
    return operation(tx);
  });
}

export async function runWithUser<T>(db: Db, userId: string, operation: (tx: DbTransaction) => Promise<T>) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.user_id', ${userId}, true)`);
    return operation(tx);
  });
}
