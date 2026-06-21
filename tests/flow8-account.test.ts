import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { leaveClinic, listTeam } from "../src/operator/team.js";
import { createDb } from "../src/db/client.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

/**
 * Flow 8 · S6 — My account (SET-05), leave-clinic path. Asserts: a member
 * leaves their own membership (disabled); the owner can't leave (403, transfer
 * first); a doctor with future bookings is blocked → the owner must resolve
 * them first (needs_owner_resolution); a doctor with none leaves cleanly; a
 * non-member clinic reads as 404; re-leaving is 404.
 */
describeWithDb("Flow 8 — my account / leave clinic (S6)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const users = { owner: randomUUID(), manager: randomUUID(), reception: randomUUID(), doctor: randomUUID(), stranger: randomUUID() };
  const tenantIds: string[] = [];

  async function withTenantTx<T>(tid: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('app.tenant_id', $1, true)", [tid]);
      const out = await fn(client);
      await client.query("commit");
      return out;
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
  }

  async function provisionClinic() {
    const tenantId = randomUUID();
    const branchId = randomUUID();
    const serviceId = randomUUID();
    const patientId = randomUUID();
    tenantIds.push(tenantId);
    await withTenantTx(tenantId, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, 'F8 Account', 'pro')", [tenantId, `f8s6-${tenantId.slice(0, 8)}`]);
      for (const role of ["owner", "manager", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1, $2, 'Main', 'Cairo', '1 St', true)", [branchId, tenantId]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1, $2, 'Consult', 30, 200)", [serviceId, tenantId]);
      await c.query("insert into patients (id, display_name) values ($1, 'P One')", [patientId]);
    });
    return { tenantId, branchId, serviceId, patientId };
  }

  async function seedDoctor(tenantId: string, userId: string, slug: string) {
    const doctorId = randomUUID();
    await withTenantTx(tenantId, (c) =>
      c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1,$2,$3,$4,$5,'Dermatology')", [doctorId, tenantId, userId, slug, `Dr ${slug}`]),
    );
    return doctorId;
  }

  async function addFutureAppointment(tenantId: string, branchId: string, doctorId: string, serviceId: string, patientId: string) {
    await withTenantTx(tenantId, (c) =>
      c.query(
        `insert into appointments (tenant_id, branch_id, doctor_id, service_id, patient_id, source, state, starts_at, ends_at, ticket_number, price_snapshot_egp)
         values ($1,$2,$3,$4,$5,'patient_online','Confirmed', now() + interval '5 days', now() + interval '5 days' + interval '30 minutes', 1, 200)`,
        [tenantId, branchId, doctorId, serviceId, patientId],
      ),
    );
  }

  beforeAll(async () => {
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `F8A ${role}`]);
    }
  });

  afterAll(async () => {
    for (const tid of tenantIds) {
      await withTenantTx(tid, (c) => c.query("delete from tenants where id = $1", [tid]));
    }
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  it("a reception member leaves cleanly; re-leaving is 404", async () => {
    const { tenantId } = await provisionClinic();
    const res = await leaveClinic(db, users.reception, tenantId);
    expect(res).toMatchObject({ status: "left" });

    const team = await listTeam(db, users.owner, tenantId);
    expect(team.find((m) => m.userId === users.reception)).toBeUndefined(); // disabled → off the roster

    // already gone → no active membership → 404
    await expect(leaveClinic(db, users.reception, tenantId)).rejects.toMatchObject({ status: 404 });
  });

  it("the owner can't leave (403, transfer ownership first)", async () => {
    const { tenantId } = await provisionClinic();
    await expect(leaveClinic(db, users.owner, tenantId)).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  it("a doctor with future bookings is blocked → owner must resolve first", async () => {
    const { tenantId, branchId, serviceId, patientId } = await provisionClinic();
    const doctorId = await seedDoctor(tenantId, users.doctor, `leave-${Date.now() % 100000}`);
    await addFutureAppointment(tenantId, branchId, doctorId, serviceId, patientId);

    const res = await leaveClinic(db, users.doctor, tenantId);
    expect(res).toMatchObject({ status: "needs_owner_resolution", futureBookings: 1 });

    // still an active member (not disabled) since the leave was blocked
    const team = await listTeam(db, users.owner, tenantId);
    expect(team.find((m) => m.userId === users.doctor)?.status).toBe("active");
  });

  it("a doctor with no future bookings leaves cleanly", async () => {
    const { tenantId } = await provisionClinic();
    await seedDoctor(tenantId, users.doctor, `clean-${Date.now() % 100000}`);
    const res = await leaveClinic(db, users.doctor, tenantId);
    expect(res).toMatchObject({ status: "left" });
  });

  it("a non-member clinic reads as 404 (never confirm another tenant)", async () => {
    const { tenantId } = await provisionClinic();
    await expect(leaveClinic(db, users.stranger, tenantId)).rejects.toMatchObject({ status: 404, code: "not_found" });
  });
});
