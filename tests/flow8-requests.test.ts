import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { acceptInvite, inviteMember } from "../src/operator/team.js";
import { declineRequest, executeRequest, listRequests } from "../src/operator/requests.js";
import { createAvailabilityException } from "../src/schedule/service.js";
import { createDb } from "../src/db/client.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

/**
 * Flow 8 · S3 — the Requests inbox (TM-02 · M-DECLINE). Asserts:
 *  · list scope — owner/manager see every request; reception/doctor see only
 *    their OWN raised requests; cross-tenant ids are invisible.
 *  · execute — owner/manager replay an availability_change request through the
 *    real cost machinery (exception inserted + affected booking cancelled);
 *    reception/doctor → 403; non-pending → 409; cross-tenant → 404.
 *  · decline — owner/manager with a mandatory note → declined; empty note → 422.
 *  Integration: a doctor raises a booked-date change (Flow 6) → it lands in the
 *  inbox → the owner executes it end to end.
 */
describeWithDb("Flow 8 — requests inbox (S3)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const users = { owner: randomUUID(), manager: randomUUID(), reception: randomUUID(), doctor: randomUUID() };
  const tenantIds: string[] = [];
  let phoneSeq = 0;
  const nextPhone = () => `+2010${String(10_000_000 + (phoneSeq += 1)).slice(0, 8)}`;
  const today = () => new Date().toISOString().slice(0, 10);
  const addDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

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
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, 'F8 Reqs', 'pro')", [tenantId, `f8s3-${tenantId.slice(0, 8)}`]);
      for (const role of ["owner", "manager", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1, $2, 'Main', 'Cairo', '1 St', true)", [branchId, tenantId]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1, $2, 'Consult', 30, 200)", [serviceId, tenantId]);
      await c.query("insert into patients (id, display_name) values ($1, 'P One')", [patientId]);
    });
    return { tenantId, branchId, serviceId, patientId };
  }

  async function seedDoctor(tenantId: string, userId: string | null, slug: string) {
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

  // Direct-insert an operator_requests row (simulates a raised escalation) for
  // the deterministic scope/guard tests.
  async function insertRequest(
    tenantId: string,
    opts: { type?: string; requestedByUserId: string; doctorId: string; branchId: string; status?: string },
  ): Promise<string> {
    const id = randomUUID();
    const payload = {
      kind: "day_off",
      startDate: today(),
      endDate: addDays(10),
      dates: [today()],
      branchIds: [opts.branchId],
      startTime: null,
      endTime: null,
      slotDurationMinutes: null,
      reason: "إجازة",
      affectedBookingIds: [],
    };
    await withTenantTx(tenantId, (c) =>
      c.query(
        `insert into operator_requests (id, tenant_id, type, status, requested_by_user_id, doctor_id, target_kind, payload, cost_preview, last_pinged_at)
         values ($1,$2,$3,$4,$5,$6,'availability_exception',$7::jsonb,$8::jsonb, now())`,
        [id, tenantId, opts.type ?? "availability_change", opts.status ?? "pending", opts.requestedByUserId, opts.doctorId, JSON.stringify(payload), JSON.stringify({ affected: 0 })],
      ),
    );
    return id;
  }

  beforeAll(async () => {
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `F8R ${role}`]);
    }
  });

  afterAll(async () => {
    for (const tid of tenantIds) {
      await withTenantTx(tid, (c) => c.query("delete from tenants where id = $1", [tid]));
    }
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  it("integration: a doctor's booked-date change raises a request the owner executes end to end", async () => {
    const { tenantId, branchId, serviceId, patientId } = await provisionClinic();
    // the doctor membership must link to a doctor row (ownDoctorId) to raise.
    const doctorId = await seedDoctor(tenantId, users.doctor, `e2e-${(phoneSeq += 1)}`);
    await addFutureAppointment(tenantId, branchId, doctorId, serviceId, patientId);

    // Doctor saves a day-off over a booked window → becomes a REQUEST (not applied).
    const raised = await createAvailabilityException(db, users.doctor, tenantId, doctorId, {
      exceptionDate: today(),
      endDate: addDays(10),
      kind: "day_off",
      reason: "مرض",
    });
    expect(raised.mode).toBe("requested");
    expect(raised.affected).toBe(1);
    const requestId = raised.request_id!;

    // It lands in the owner's inbox as pending.
    const ownerInbox = await listRequests(db, users.owner, tenantId);
    const card = ownerInbox.find((r) => r.id === requestId);
    expect(card).toMatchObject({ status: "pending", type: "availability_change", doctorId, affectedCount: 1 });
    expect(card?.doctorName).toBeTruthy();
    expect(card?.requestedByName).toBeTruthy();

    // Owner executes → the exception applies and the booking is cancelled.
    const result = await executeRequest(db, users.owner, tenantId, requestId, { notify: true });
    expect(result).toMatchObject({ status: "executed", affected: 1, cancelled: 1 });

    const appt = await withTenantTx(tenantId, (c) => c.query("select state from appointments where doctor_id = $1", [doctorId]));
    expect(appt.rows[0].state).toBe("CancelledByClinic");
    const exc = await withTenantTx(tenantId, (c) => c.query("select count(*)::int as n from availability_exceptions where doctor_id = $1", [doctorId]));
    expect(exc.rows[0].n).toBeGreaterThan(0);
    const req = await withTenantTx(tenantId, (c) => c.query("select status, resolved_by_user_id from operator_requests where id = $1", [requestId]));
    expect(req.rows[0].status).toBe("executed");
    expect(req.rows[0].resolved_by_user_id).toBe(users.owner);
  });

  it("list scope: owner & manager see all; each requester sees only their own", async () => {
    const { tenantId, branchId } = await provisionClinic();
    const docDoctorId = await seedDoctor(tenantId, users.doctor, `scope-${(phoneSeq += 1)}`);
    const byDoctor = await insertRequest(tenantId, { requestedByUserId: users.doctor, doctorId: docDoctorId, branchId });
    const byReception = await insertRequest(tenantId, { requestedByUserId: users.reception, doctorId: docDoctorId, branchId });

    const ownerInbox = await listRequests(db, users.owner, tenantId);
    expect(ownerInbox.map((r) => r.id).sort()).toEqual([byDoctor, byReception].sort());

    const managerInbox = await listRequests(db, users.manager, tenantId);
    expect(managerInbox.length).toBe(2);

    const doctorInbox = await listRequests(db, users.doctor, tenantId);
    expect(doctorInbox.map((r) => r.id)).toEqual([byDoctor]);
    expect(doctorInbox[0]?.isMine).toBe(true);

    const receptionInbox = await listRequests(db, users.reception, tenantId);
    expect(receptionInbox.map((r) => r.id)).toEqual([byReception]);
  });

  it("execute guards: reception/doctor are denied (403); non-pending is 409", async () => {
    const { tenantId, branchId } = await provisionClinic();
    const doctorId = await seedDoctor(tenantId, users.doctor, `guard-${(phoneSeq += 1)}`);
    const reqId = await insertRequest(tenantId, { requestedByUserId: users.doctor, doctorId, branchId });

    await expect(executeRequest(db, users.reception, tenantId, reqId, {})).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(executeRequest(db, users.doctor, tenantId, reqId, {})).rejects.toMatchObject({ status: 403, code: "forbidden" });

    // first execute (manager) succeeds, second is 409 (already resolved)
    await expect(executeRequest(db, users.manager, tenantId, reqId, { notify: false })).resolves.toMatchObject({ status: "executed" });
    await expect(executeRequest(db, users.owner, tenantId, reqId, {})).rejects.toMatchObject({ status: 409, code: "conflict" });
  });

  it("decline: owner declines with a note; empty note is 422; reception denied", async () => {
    const { tenantId, branchId } = await provisionClinic();
    const doctorId = await seedDoctor(tenantId, users.doctor, `decline-${(phoneSeq += 1)}`);
    const reqId = await insertRequest(tenantId, { requestedByUserId: users.doctor, doctorId, branchId });

    await expect(declineRequest(db, users.owner, tenantId, reqId, { note: "   " })).rejects.toMatchObject({ status: 422 });
    await expect(declineRequest(db, users.reception, tenantId, reqId, { note: "no" })).rejects.toMatchObject({ status: 403 });

    const declined = await declineRequest(db, users.owner, tenantId, reqId, { note: "لنُبقِها؛ سأتصل بهم" });
    expect(declined.status).toBe("declined");
    const req = await withTenantTx(tenantId, (c) => c.query("select status, resolution from operator_requests where id = $1", [reqId]));
    expect(req.rows[0].status).toBe("declined");
    expect(req.rows[0].resolution).toContain("سأتصل");
  });

  it("cross-tenant request id reads as 404 on execute and decline", async () => {
    const a = await provisionClinic();
    const b = await provisionClinic();
    const bDoctor = await seedDoctor(b.tenantId, users.doctor, `xt-${(phoneSeq += 1)}`);
    const bReq = await insertRequest(b.tenantId, { requestedByUserId: users.doctor, doctorId: bDoctor, branchId: b.branchId });

    await expect(executeRequest(db, users.owner, a.tenantId, bReq, {})).rejects.toMatchObject({ status: 404 });
    await expect(declineRequest(db, users.owner, a.tenantId, bReq, { note: "x" })).rejects.toMatchObject({ status: 404 });
  });
});
