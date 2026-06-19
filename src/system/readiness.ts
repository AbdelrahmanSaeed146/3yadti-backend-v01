import type { Pool } from "pg";

export type ReadinessCheckStatus = "ready" | "not_ready" | "not_initialized";

export type ReadinessCheckResult = {
  database: ReadinessCheckStatus;
  migrations: ReadinessCheckStatus;
  tenantContext: ReadinessCheckStatus;
  jobs: ReadinessCheckStatus;
};

export type ReadinessCheck = () => Promise<ReadinessCheckResult>;

const readinessTenantId = "00000000-0000-0000-0000-000000000000";

export function createDbReadinessCheck(pool: Pool): ReadinessCheck {
  return async () => {
    const client = await pool.connect();

    try {
      await client.query("select 1");

      const migrationsResult = await client.query<{ exists: boolean }>(`
        select exists (
          select 1
          from information_schema.tables
          where table_schema = 'drizzle'
            and table_name = '__drizzle_migrations'
        ) as exists
      `);

      const tenantResult = await client.query<{ tenant_id: string }>(
        "select set_config('app.tenant_id', $1, true) as tenant_id",
        [readinessTenantId],
      );

      // Query pg_namespace (not information_schema.schemata): the readiness pool
      // connects as the runtime role (app_runtime), which lacks USAGE on the pgboss
      // schema, so information_schema would hide it and falsely report not_initialized
      // even when pg-boss is running. pg_namespace is visible to every role.
      const jobsResult = await client.query<{ exists: boolean }>(`
        select exists (
          select 1
          from pg_namespace
          where nspname = 'pgboss'
        ) as exists
      `);

      return {
        database: "ready",
        migrations: migrationsResult.rows[0]?.exists ? "ready" : "not_ready",
        tenantContext: tenantResult.rows[0]?.tenant_id === readinessTenantId ? "ready" : "not_ready",
        jobs: jobsResult.rows[0]?.exists ? "ready" : "not_initialized",
      };
    } finally {
      client.release();
    }
  };
}
