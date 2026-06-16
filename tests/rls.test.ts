import { randomUUID } from "node:crypto";

import "dotenv/config";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

describeWithDb("foundation RLS", () => {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1, options: `-c role=${runtimeRole}` });
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const userA = randomUUID();

  beforeAll(async () => {
    await pool.query("insert into users (id, display_name) values ($1, $2)", [userA, "RLS Test User"]);

    for (const [tenantId, slug] of [
      [tenantA, `rls-a-${tenantA}`],
      [tenantB, `rls-b-${tenantB}`],
    ]) {
      await pool.query("begin");
      try {
        await pool.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
        await pool.query("insert into tenants (id, slug, display_name) values ($1, $2, $3)", [tenantId, slug, `RLS ${slug}`]);
        await pool.query("commit");
      } catch (error) {
        await pool.query("rollback");
        throw error;
      }
    }
  });

  afterAll(async () => {
    for (const tenantId of [tenantA, tenantB]) {
      await pool.query("begin");
      try {
        await pool.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
        await pool.query("delete from tenants where id = $1", [tenantId]);
        await pool.query("commit");
      } catch {
        await pool.query("rollback");
      }
    }

    await pool.query("delete from users where id = $1", [userA]);
    await pool.end();
  });

  it("fails closed when tenant context is missing", async () => {
    await pool.query("select set_config('app.tenant_id', '', false)");

    const result = await pool.query("select id from tenants where id in ($1, $2)", [tenantA, tenantB]);

    expect(result.rows).toHaveLength(0);
  });

  it("returns only rows for the active tenant context", async () => {
    await pool.query("select set_config('app.tenant_id', $1, false)", [tenantA]);

    const result = await pool.query<{ id: string }>("select id from tenants where id in ($1, $2) order by id", [tenantA, tenantB]);

    expect(result.rows).toEqual([{ id: tenantA }]);
  });

  it("does not update a different tenant row", async () => {
    await pool.query("select set_config('app.tenant_id', $1, false)", [tenantA]);

    const result = await pool.query("update tenants set display_name = 'blocked cross tenant update' where id = $1", [tenantB]);

    expect(result.rowCount).toBe(0);
  });
});
