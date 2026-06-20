import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { requirePermission } from "../src/auth/permissions.js";
import { writeAuditLog } from "../src/audit/service.js";
import { createDb } from "../src/db/client.js";
import { runWithTenant } from "../src/db/tenant.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

const FLOW5_PERMISSIONS = [
  "appointment.view",
  "appointment.mark_no_show",
  "session.start_close",
  "session.force_close",
  "queue.manage",
  "queue.call_next",
  "queue.mark_seen",
  "walkin.add",
  "walkin.skip_otp",
  "delay.broadcast",
];

// Granted-permission count per role from PERMISSIONS_SEED_CATALOG §2
// (catalog "own" → the role holds it; ownership is a service-layer check).
const EXPECTED_GRANT_COUNTS: Record<string, number> = {
  owner: 10,
  manager: 8,
  reception: 6,
  doctor: 6,
};

const FLOW5_TABLES = ["clinic_sessions", "session_doctors", "queue_entries", "queue_events", "walkin_verification_events"];

describeWithDb("Flow 5 foundations (S0)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  const branchId = randomUUID();
  const doctorId = randomUUID();
  const serviceId = randomUUID();
  const patientId = randomUUID();
  const auditRequestId = `req_test_flow5_${randomUUID().slice(0, 8)}`;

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
    // Users + patient are global identity rows (no tenant RLS).
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `Flow5 ${role}`]);
    }
    await pool.query("insert into patients (id, display_name) values ($1, $2)", [patientId, "Flow5 Patient"]);

    // Tenant-scoped seed under the clinic's RLS context.
    await withTenantTx(tenantId, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, $3, 'pro')", [tenantId, `flow5-${tenantId.slice(0, 8)}`, "Flow5 Clinic"]);
      for (const role of MEMBER_ROLES) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1, $2, 'Main', 'Cairo', '1 St', true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1, $2, $3, 'dr-flow5', 'Dr Flow5', 'Dentistry')", [doctorId, tenantId, users.doctor]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1, $2, 'Checkup', 30, 200)", [serviceId, tenantId]);
    });
  });

  afterAll(async () => {
    await withTenantTx(tenantId, (c) => c.query("delete from tenants where id = $1", [tenantId]));
    await pool.query("delete from patients where id = $1", [patientId]);
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.query("delete from audit_logs where request_id = $1", [auditRequestId]);
    await pool.end();
  });

  describe("RBAC permission catalog", () => {
    it("seeds all 10 Flow 5 permission keys", async () => {
      const result = await pool.query<{ count: string }>("select count(*)::int as count from permissions where key = any($1::text[])", [FLOW5_PERMISSIONS]);
      expect(Number(result.rows[0]?.count)).toBe(FLOW5_PERMISSIONS.length);
    });

    it("grants the catalog-correct permission count per role", async () => {
      const result = await pool.query<{ role_key: string; count: string }>(
        "select role_key, count(*)::int as count from role_permissions where permission_key = any($1::text[]) group by role_key",
        [FLOW5_PERMISSIONS],
      );
      const counts = Object.fromEntries(result.rows.map((r) => [r.role_key, Number(r.count)]));
      expect(counts).toMatchObject(EXPECTED_GRANT_COUNTS);
    });

    it("requirePermission resolves the role when the permission is granted", async () => {
      await expect(requirePermission(db, users.owner, tenantId, "session.force_close")).resolves.toEqual({ roleKey: "owner", userId: users.owner });
      await expect(requirePermission(db, users.doctor, tenantId, "queue.call_next")).resolves.toEqual({ roleKey: "doctor", userId: users.doctor });
      await expect(requirePermission(db, users.reception, tenantId, "walkin.add")).resolves.toEqual({ roleKey: "reception", userId: users.reception });
    });

    it("requirePermission 403s when the role lacks the permission", async () => {
      // reception cannot start/close, manager cannot call-next, doctor cannot force-close.
      await expect(requirePermission(db, users.reception, tenantId, "session.start_close")).rejects.toMatchObject({ status: 403, code: "forbidden" });
      await expect(requirePermission(db, users.manager, tenantId, "queue.call_next")).rejects.toMatchObject({ status: 403, code: "forbidden" });
      await expect(requirePermission(db, users.doctor, tenantId, "session.force_close")).rejects.toMatchObject({ status: 403, code: "forbidden" });
    });

    it("requirePermission 404s for a non-member (no cross-tenant leak)", async () => {
      await expect(requirePermission(db, users.outsider, tenantId, "appointment.view")).rejects.toMatchObject({ status: 404, code: "not_found" });
    });
  });

  describe("Row-Level Security on the 5 new tables", () => {
    it("forces RLS and installs a tenant-isolation policy on every table", async () => {
      const rls = await pool.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `select c.relname, c.relrowsecurity, c.relforcerowsecurity
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relname = any($1::text[])`,
        [FLOW5_TABLES],
      );
      expect(rls.rows).toHaveLength(FLOW5_TABLES.length);
      for (const row of rls.rows) {
        expect(row.relrowsecurity, `${row.relname} rowsecurity`).toBe(true);
        expect(row.relforcerowsecurity, `${row.relname} forcerowsecurity`).toBe(true);
      }

      const policies = await pool.query<{ tablename: string }>(
        "select tablename from pg_policies where schemaname = 'public' and tablename = any($1::text[]) and policyname = tablename || '_tenant_isolation'",
        [FLOW5_TABLES],
      );
      expect(policies.rows.map((r) => r.tablename).sort()).toEqual([...FLOW5_TABLES].sort());
    });

    it("isolates rows by tenant context (clinic_sessions)", async () => {
      const sessionId = randomUUID();
      await withTenantTx(tenantId, (c) =>
        c.query("insert into clinic_sessions (id, tenant_id, branch_id, business_date) values ($1, $2, $3, current_date)", [sessionId, tenantId, branchId]),
      );

      // Visible inside the owning tenant context.
      const own = await withTenantTx(tenantId, (c) => c.query("select id from clinic_sessions where id = $1", [sessionId]));
      expect(own.rowCount).toBe(1);

      // Invisible under a different tenant context and with no context.
      const cross = await withTenantTx(otherTenantId, (c) => c.query("select id from clinic_sessions where id = $1", [sessionId]));
      expect(cross.rowCount).toBe(0);

      await pool.query("select set_config('app.tenant_id', '', false)");
      const noCtx = await pool.query("select id from clinic_sessions where id = $1", [sessionId]);
      expect(noCtx.rowCount).toBe(0);
    });
  });

  describe("InConsultation singleton guard", () => {
    it("allows one InConsultation per doctor and rejects a second", async () => {
      const apptA = randomUUID();
      const apptB = randomUUID();
      const insert = (id: string, startsAt: string, endsAt: string) =>
        `insert into appointments (id, tenant_id, branch_id, doctor_id, service_id, patient_id, source, state, starts_at, ends_at)
         values ('${id}', '${tenantId}', '${branchId}', '${doctorId}', '${serviceId}', '${patientId}', 'walk_in', 'InConsultation', '${startsAt}', '${endsAt}')`;

      // First InConsultation for the doctor — allowed.
      await withTenantTx(tenantId, (c) => c.query(insert(apptA, "2026-07-01 10:00:00+00", "2026-07-01 10:30:00+00")));

      // Second InConsultation, non-overlapping time (so the EXCLUDE range guard
      // passes and we isolate the partial-unique singleton) — rejected.
      let error: (Error & { code?: string; constraint?: string }) | undefined;
      try {
        await withTenantTx(tenantId, (c) => c.query(insert(apptB, "2026-07-01 11:00:00+00", "2026-07-01 11:30:00+00")));
      } catch (e) {
        error = e as Error & { code?: string; constraint?: string };
      }
      expect(error?.code).toBe("23505");
      expect(String(error?.constraint)).toContain("in_consultation");
    });
  });

  describe("Audit log writer", () => {
    it("writes an audit row atomically inside the tenant transaction and isolates it by tenant", async () => {
      await runWithTenant(db, tenantId, (tx) =>
        writeAuditLog(tx, {
          action: "test.audit",
          targetType: "session_doctor",
          targetId: doctorId,
          requestId: auditRequestId,
          tenantId,
          actorUserId: users.owner,
          metadata: { affected: 3 },
        }),
      );

      const own = await withTenantTx(tenantId, (c) =>
        c.query<{ action: string; metadata: Record<string, unknown> }>("select action, metadata from audit_logs where request_id = $1", [auditRequestId]),
      );
      expect(own.rowCount).toBe(1);
      expect(own.rows[0]?.action).toBe("test.audit");
      expect(own.rows[0]?.metadata).toMatchObject({ affected: 3 });

      const cross = await withTenantTx(otherTenantId, (c) => c.query("select action from audit_logs where request_id = $1", [auditRequestId]));
      expect(cross.rowCount).toBe(0);
    });
  });
});
