import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createService,
  deleteService,
  listServices,
  replaceDoctorServices,
  updateService,
} from "../src/operator/onboarding.js";
import { createDb } from "../src/db/client.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

/**
 * Flow 8 · S1 — service catalog (CAT-01). Asserts the catalog moved off the
 * legacy owner/manager setup gate onto the seeded permission catalog:
 *   · service.view  → all four roles (reception/doctor can read for walk-ins)
 *   · service.manage → owner/manager only (create/edit/hide/delete)
 * plus the two invariants: at least one active service must remain, and a
 * service with live bookings (future) / booking history (FK) can't be deleted —
 * it must be hidden instead.
 */
describeWithDb("Flow 8 — service catalog (S1)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const users = { owner: randomUUID(), manager: randomUUID(), reception: randomUUID(), doctor: randomUUID() };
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

  // Provision an isolated clinic (tenant + 4 role memberships + branch + doctor +
  // patient) so per-test active-service counts stay predictable.
  async function provisionClinic() {
    const tenantId = randomUUID();
    const branchId = randomUUID();
    const doctorId = randomUUID();
    const patientId = randomUUID();
    tenantIds.push(tenantId);
    await withTenantTx(tenantId, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, 'F8 Services', 'pro')", [tenantId, `f8s1-${tenantId.slice(0, 8)}`]);
      for (const role of ["owner", "manager", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1, $2, 'Main', 'Cairo', '1 St', true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, slug, display_name, specialty) values ($1, $2, 'dr-a', 'Dr Alpha', 'Dermatology')", [doctorId, tenantId]);
      await c.query("insert into patients (id, display_name) values ($1, 'P One')", [patientId]);
    });
    return { tenantId, branchId, doctorId, patientId };
  }

  // Insert an appointment for `serviceId` directly (bypasses booking funnel).
  async function addAppointment(
    tenantId: string,
    branchId: string,
    doctorId: string,
    patientId: string,
    serviceId: string,
    startsExpr: string,
    state: string,
  ) {
    await withTenantTx(tenantId, (c) =>
      c.query(
        `insert into appointments (tenant_id, branch_id, doctor_id, service_id, patient_id, source, state, starts_at, ends_at, ticket_number, price_snapshot_egp)
         values ($1,$2,$3,$4,$5,'patient_online',$6, ${startsExpr}, ${startsExpr} + interval '30 minutes', 1, 200)`,
        [tenantId, branchId, doctorId, serviceId, patientId, state],
      ),
    );
  }

  beforeAll(async () => {
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `F8 ${role}`]);
    }
  });

  afterAll(async () => {
    for (const tid of tenantIds) {
      await withTenantTx(tid, (c) => c.query("delete from tenants where id = $1", [tid]));
    }
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  it("service.view: every role can list the catalog (reception/doctor included)", async () => {
    const { tenantId } = await provisionClinic();
    await createService(db, users.owner, tenantId, { name: "Consult", durationMinutes: 30, priceEgp: 200 });

    for (const role of ["owner", "manager", "reception", "doctor"] as const) {
      const rows = await listServices(db, users[role], tenantId);
      expect(rows.map((r) => r.name)).toContain("Consult");
    }
  });

  it("service.manage: reception & doctor are denied create / update / delete (403)", async () => {
    const { tenantId } = await provisionClinic();
    const svc = await createService(db, users.owner, tenantId, { name: "Cleaning", durationMinutes: 30, priceEgp: 150 });

    await expect(createService(db, users.reception, tenantId, { name: "X", durationMinutes: 15 })).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(createService(db, users.doctor, tenantId, { name: "Y", durationMinutes: 15 })).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(updateService(db, users.reception, tenantId, svc.id, { priceEgp: 999 })).rejects.toMatchObject({ status: 403 });
    await expect(deleteService(db, users.doctor, tenantId, svc.id)).rejects.toMatchObject({ status: 403 });
    // doctor_service mapping is owner/manager too
    await expect(replaceDoctorServices(db, users.reception, tenantId, randomUUID(), [])).rejects.toMatchObject({ status: 403 });
  });

  it("owner & manager have full CRUD", async () => {
    const { tenantId } = await provisionClinic();
    const created = await createService(db, users.owner, tenantId, { name: "Filling", durationMinutes: 30, priceEgp: 300 });
    const updated = await updateService(db, users.manager, tenantId, created.id, { name: "Filling+", priceEgp: 350 });
    expect(updated.name).toBe("Filling+");
    expect(updated.priceEgp).toBe(350);
  });

  it("invariant: at least one active service must remain", async () => {
    const { tenantId } = await provisionClinic();
    const only = await createService(db, users.owner, tenantId, { name: "Solo", durationMinutes: 30 });

    // hide the only active service → blocked
    await expect(updateService(db, users.owner, tenantId, only.id, { status: "hidden" })).rejects.toMatchObject({ status: 400, code: "last_active_service" });
    // delete the only active service → blocked too
    await expect(deleteService(db, users.owner, tenantId, only.id)).rejects.toMatchObject({ status: 400, code: "last_active_service" });

    // add a second active; now hiding the first is allowed
    await createService(db, users.owner, tenantId, { name: "Second", durationMinutes: 30 });
    const hidden = await updateService(db, users.owner, tenantId, only.id, { status: "hidden" });
    expect(hidden.status).toBe("hidden");

    // hidden is excluded by default, included with the flag
    const visible = await listServices(db, users.owner, tenantId);
    expect(visible.map((r) => r.name)).not.toContain("Solo");
    const withHidden = await listServices(db, users.owner, tenantId, true);
    expect(withHidden.map((r) => r.name)).toContain("Solo");
  });

  it("delete blocked by a future booking (409); hide is allowed", async () => {
    const { tenantId, branchId, doctorId, patientId } = await provisionClinic();
    const keep = await createService(db, users.owner, tenantId, { name: "Keep", durationMinutes: 30 });
    const booked = await createService(db, users.owner, tenantId, { name: "Booked", durationMinutes: 30, priceEgp: 200 });
    await addAppointment(tenantId, branchId, doctorId, patientId, booked.id, "now() + interval '5 days'", "Confirmed");

    await expect(deleteService(db, users.owner, tenantId, booked.id)).rejects.toMatchObject({ status: 409, code: "service_in_use" });
    // hide works (keep stays active so the last-active rule isn't hit)
    const hidden = await updateService(db, users.owner, tenantId, booked.id, { status: "hidden" });
    expect(hidden.status).toBe("hidden");
    expect(keep.status).toBe("active");
  });

  it("delete blocked by booking history via the restrict FK (409)", async () => {
    const { tenantId, branchId, doctorId, patientId } = await provisionClinic();
    await createService(db, users.owner, tenantId, { name: "Keep2", durationMinutes: 30 });
    const past = await createService(db, users.owner, tenantId, { name: "Past", durationMinutes: 30, priceEgp: 200 });
    await addAppointment(tenantId, branchId, doctorId, patientId, past.id, "now() - interval '10 days'", "Seen");

    await expect(deleteService(db, users.owner, tenantId, past.id)).rejects.toMatchObject({ status: 409, code: "service_in_use" });
  });

  it("delete succeeds for a service with no bookings", async () => {
    const { tenantId } = await provisionClinic();
    await createService(db, users.owner, tenantId, { name: "Anchor", durationMinutes: 30 });
    const throwaway = await createService(db, users.owner, tenantId, { name: "Throwaway", durationMinutes: 15 });

    const result = await deleteService(db, users.owner, tenantId, throwaway.id);
    expect(result).toMatchObject({ id: throwaway.id });
    const remaining = await listServices(db, users.owner, tenantId, true);
    expect(remaining.map((r) => r.name)).not.toContain("Throwaway");
  });

  it("cross-tenant service id reads as 404 (never a 403 existence leak)", async () => {
    const a = await provisionClinic();
    const b = await provisionClinic();
    const bSvc = await createService(db, users.owner, b.tenantId, { name: "Bservice", durationMinutes: 30 });

    // owner of A acting on A's tenant, but with B's service id → not visible → 404
    await expect(updateService(db, users.owner, a.tenantId, bSvc.id, { priceEgp: 1 })).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(deleteService(db, users.owner, a.tenantId, bSvc.id)).rejects.toMatchObject({ status: 404, code: "not_found" });
  });
});
