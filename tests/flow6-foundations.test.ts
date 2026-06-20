import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { requirePermission } from "../src/auth/permissions.js";
import { createDb } from "../src/db/client.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

const FLOW6_PERMISSIONS = [
  "appointment.create",
  "appointment.cancel",
  "appointment.reschedule",
  "appointment.reassign",
  "appointment.bulk_cancel_day",
  "hold.create_release",
  "availability.manage_own_free",
  "availability.request",
  "availability.manage_any",
];

// Granted-permission count per role from PERMISSIONS_SEED_CATALOG §1 + §8
// (catalog "own" → the role holds it; ownership is a service-layer check).
const EXPECTED_GRANT_COUNTS: Record<string, number> = {
  owner: 8,
  manager: 7,
  reception: 5,
  doctor: 3,
};

const FLOW6_TABLES = ["availability_exceptions", "closures", "operator_requests"];

describeWithDb("Flow 6 foundations (S0)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  const branchId = randomUUID();
  const doctorId = randomUUID();
  const serviceId = randomUUID();

  const users = {
    owner: randomUUID(),
    manager: randomUUID(),
    reception: randomUUID(),
    doctor: randomUUID(),
    outsider: randomUUID(),
  };
  const MEMBER_ROLES = ["owner", "manager", "reception", "doctor"] as const;

  async function withTenantTx<T>(tid: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('app.tenant_id', $1, true)", [tid]);
      const result = await fn(client);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `Flow6 ${role}`]);
    }

    await withTenantTx(tenantId, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, $3, 'pro')", [tenantId, `flow6-${tenantId.slice(0, 8)}`, "Flow6 Clinic"]);
      for (const role of MEMBER_ROLES) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1, $2, 'Main', 'Cairo', '1 St', true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1, $2, $3, 'dr-flow6', 'Dr Flow6', 'Dentistry')", [doctorId, tenantId, users.doctor]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1, $2, 'Checkup', 30, 200)", [serviceId, tenantId]);
    });
  });

  afterAll(async () => {
    await withTenantTx(tenantId, (c) => c.query("delete from tenants where id = $1", [tenantId]));
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  describe("RBAC permission catalog", () => {
    it("seeds all 9 Flow 6 permission keys", async () => {
      const result = await pool.query<{ count: string }>("select count(*)::int as count from permissions where key = any($1::text[])", [FLOW6_PERMISSIONS]);
      expect(Number(result.rows[0]?.count)).toBe(FLOW6_PERMISSIONS.length);
    });

    it("grants the catalog-correct permission count per role", async () => {
      const result = await pool.query<{ role_key: string; count: string }>(
        "select role_key, count(*)::int as count from role_permissions where permission_key = any($1::text[]) group by role_key",
        [FLOW6_PERMISSIONS],
      );
      const counts = Object.fromEntries(result.rows.map((r) => [r.role_key, Number(r.count)]));
      expect(counts).toMatchObject(EXPECTED_GRANT_COUNTS);
    });

    it("requirePermission resolves the role when the permission is granted", async () => {
      await expect(requirePermission(db, users.owner, tenantId, "appointment.cancel")).resolves.toEqual({ roleKey: "owner", userId: users.owner });
      await expect(requirePermission(db, users.reception, tenantId, "appointment.reschedule")).resolves.toEqual({ roleKey: "reception", userId: users.reception });
      await expect(requirePermission(db, users.doctor, tenantId, "availability.manage_own_free")).resolves.toEqual({ roleKey: "doctor", userId: users.doctor });
    });

    it("requirePermission 403s when the role lacks the permission", async () => {
      // doctors never cancel/reschedule/reassign; reception has no bulk; doctor has no manage_any.
      await expect(requirePermission(db, users.doctor, tenantId, "appointment.cancel")).rejects.toMatchObject({ status: 403, code: "forbidden" });
      await expect(requirePermission(db, users.reception, tenantId, "appointment.bulk_cancel_day")).rejects.toMatchObject({ status: 403, code: "forbidden" });
      await expect(requirePermission(db, users.doctor, tenantId, "availability.manage_any")).rejects.toMatchObject({ status: 403, code: "forbidden" });
    });

    it("requirePermission 404s for a non-member (no cross-tenant leak)", async () => {
      await expect(requirePermission(db, users.outsider, tenantId, "appointment.create")).rejects.toMatchObject({ status: 404, code: "not_found" });
    });
  });

  describe("Row-Level Security on the 3 new tables", () => {
    it("forces RLS and installs a tenant-isolation policy on every table", async () => {
      const rls = await pool.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `select c.relname, c.relrowsecurity, c.relforcerowsecurity
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relname = any($1::text[])`,
        [FLOW6_TABLES],
      );
      expect(rls.rows).toHaveLength(FLOW6_TABLES.length);
      for (const row of rls.rows) {
        expect(row.relrowsecurity, `${row.relname} rowsecurity`).toBe(true);
        expect(row.relforcerowsecurity, `${row.relname} forcerowsecurity`).toBe(true);
      }

      const policies = await pool.query<{ tablename: string }>(
        "select tablename from pg_policies where schemaname = 'public' and tablename = any($1::text[]) and policyname = tablename || '_tenant_isolation'",
        [FLOW6_TABLES],
      );
      expect(policies.rows.map((r) => r.tablename).sort()).toEqual([...FLOW6_TABLES].sort());
    });

    it("isolates rows by tenant context (closures)", async () => {
      const closureId = randomUUID();
      await withTenantTx(tenantId, (c) =>
        c.query("insert into closures (id, tenant_id, branch_id, starts_on, ends_on, reason) values ($1, $2, $3, '2026-07-10', '2026-07-12', 'Eid')", [closureId, tenantId, branchId]),
      );

      const own = await withTenantTx(tenantId, (c) => c.query("select id from closures where id = $1", [closureId]));
      expect(own.rowCount).toBe(1);

      const cross = await withTenantTx(otherTenantId, (c) => c.query("select id from closures where id = $1", [closureId]));
      expect(cross.rowCount).toBe(0);

      await pool.query("select set_config('app.tenant_id', '', false)");
      const noCtx = await pool.query("select id from closures where id = $1", [closureId]);
      expect(noCtx.rowCount).toBe(0);
    });
  });

  describe("New-table constraints", () => {
    it("rejects a custom_hours availability exception with no window", async () => {
      let error: (Error & { code?: string; constraint?: string }) | undefined;
      try {
        await withTenantTx(tenantId, (c) =>
          c.query("insert into availability_exceptions (tenant_id, doctor_id, branch_id, exception_date, kind) values ($1, $2, $3, '2026-07-15', 'custom_hours')", [tenantId, doctorId, branchId]),
        );
      } catch (e) {
        error = e as Error & { code?: string; constraint?: string };
      }
      expect(error?.code).toBe("23514");
      expect(String(error?.constraint)).toContain("availability_exceptions_custom_hours");
    });

    it("accepts a day_off exception with no window", async () => {
      const result = await withTenantTx(tenantId, (c) =>
        c.query("insert into availability_exceptions (tenant_id, doctor_id, branch_id, exception_date, kind, reason) values ($1, $2, $3, '2026-07-16', 'day_off', 'Conference') returning id", [tenantId, doctorId, branchId]),
      );
      expect(result.rowCount).toBe(1);
    });

    it("rejects a closure whose end precedes its start", async () => {
      let error: (Error & { code?: string; constraint?: string }) | undefined;
      try {
        await withTenantTx(tenantId, (c) =>
          c.query("insert into closures (tenant_id, branch_id, starts_on, ends_on) values ($1, $2, '2026-08-05', '2026-08-01')", [tenantId, branchId]),
        );
      } catch (e) {
        error = e as Error & { code?: string; constraint?: string };
      }
      expect(error?.code).toBe("23514");
      expect(String(error?.constraint)).toContain("closures_range");
    });

    it("rejects an operator request with an unknown status", async () => {
      let error: (Error & { code?: string; constraint?: string }) | undefined;
      try {
        await withTenantTx(tenantId, (c) =>
          c.query("insert into operator_requests (tenant_id, type, status) values ($1, 'availability_change', 'bogus')", [tenantId]),
        );
      } catch (e) {
        error = e as Error & { code?: string; constraint?: string };
      }
      expect(error?.code).toBe("23514");
      expect(String(error?.constraint)).toContain("operator_requests_status");
    });
  });

  describe("Operator hold precedence (Flow 6 invariant)", () => {
    const holdInsert = (id: string, type: string, startsAt: string, endsAt: string) =>
      `insert into appointment_holds (id, tenant_id, doctor_id, branch_id, hold_type, starts_at, ends_at, expires_at)
       values ('${id}', '${tenantId}', '${doctorId}', '${branchId}', '${type}', '${startsAt}', '${endsAt}', '${endsAt}')`;

    it("rejects an operator hold overlapping an active patient pencil hold", async () => {
      const pencil = randomUUID();
      const operator = randomUUID();
      // A patient is mid-booking on this slot (active pencil hold).
      await withTenantTx(tenantId, (c) => c.query(holdInsert(pencil, "patient_pencil", "2026-09-01 10:00:00+00", "2026-09-01 10:30:00+00")));

      // The operator tries to hold the same slot — the EXCLUDE range guard rejects it
      // (CONSTANTS §8: patient pencil-hold > operator hold).
      let error: (Error & { code?: string; constraint?: string }) | undefined;
      try {
        await withTenantTx(tenantId, (c) => c.query(holdInsert(operator, "operator", "2026-09-01 10:00:00+00", "2026-09-01 10:30:00+00")));
      } catch (e) {
        error = e as Error & { code?: string; constraint?: string };
      }
      expect(error?.code).toBe("23P01");
      expect(String(error?.constraint)).toContain("appointment_holds_active_range");
    });

    it("allows an operator hold once the conflicting hold is released", async () => {
      const pencil = randomUUID();
      const operator = randomUUID();
      await withTenantTx(tenantId, (c) => c.query(holdInsert(pencil, "patient_pencil", "2026-09-02 10:00:00+00", "2026-09-02 10:30:00+00")));
      await withTenantTx(tenantId, (c) => c.query("update appointment_holds set released_at = now() where id = $1", [pencil]));

      const result = await withTenantTx(tenantId, (c) => c.query(holdInsert(operator, "operator", "2026-09-02 10:00:00+00", "2026-09-02 10:30:00+00") + " returning id"));
      expect(result.rowCount).toBe(1);
    });
  });
});
