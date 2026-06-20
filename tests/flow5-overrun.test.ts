import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDb } from "../src/db/client.js";
import { runWithTenant } from "../src/db/tenant.js";
import { addWalkin, authorizeQueueStream, callNext, getDoctorQueue, queueSignature } from "../src/queue/service.js";
import { loadQueueSignals } from "../src/queue/signals.js";
import { startSession } from "../src/sessions/service.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

// Walk-ins are created on the fly by the service (account-by-phone); cleaned by phone.
const WALKIN_A = "+201155594001";
const WALKIN_B = "+201155594002";

describeWithDb("Flow 5 (P4.4 #6) — over-run alert", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const tenantId = randomUUID();
  const branchId = randomUUID();
  const doctorId = randomUUID(); // owned by doctorUser
  const serviceId = randomUUID(); // 30-min service
  const pBooked = randomUUID();
  const users = {
    owner: randomUUID(),
    reception: randomUUID(),
    doctorUser: randomUUID(),
  };

  let session = ""; // doctor's open session_doctor id

  async function withTenantTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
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
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `O ${role}`]);
    }
    await pool.query("insert into patients (id, display_name) values ($1, $2)", [pBooked, "OP booked"]);
    await pool.query("insert into patient_phones (patient_id, phone_e164, is_primary, verified_at) values ($1,$2,true, now())", [pBooked, "+201155594010"]);

    await withTenantTx(async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key, timezone) values ($1,$2,$3,'pro','Africa/Cairo')", [tenantId, `o-${tenantId.slice(0, 8)}`, "Overrun Clinic"]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,'owner','active')", [tenantId, users.owner]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,'reception','active')", [tenantId, users.reception]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,'doctor','active')", [tenantId, users.doctorUser]);
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1,$2,'Main','Cairo','1 St',true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1,$2,$3,'dr-o1','Dr Over','Dentistry')", [doctorId, tenantId, users.doctorUser]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1,$2,'Checkup',30,200)", [serviceId, tenantId]);
      // A booked + checked-in patient at 09:00 today (ticket 1) — the one we seat + over-run.
      await c.query(
        `insert into appointments (tenant_id, branch_id, doctor_id, service_id, patient_id, source, state, starts_at, ends_at, ticket_number)
         values ($1,$2,$3,$4,$5,'patient_online','CheckedIn',
           (((now() AT TIME ZONE 'Africa/Cairo')::date + '09:00'::time) AT TIME ZONE 'Africa/Cairo'),
           (((now() AT TIME ZONE 'Africa/Cairo')::date + '09:00'::time) AT TIME ZONE 'Africa/Cairo') + interval '30 minutes', 1)`,
        [tenantId, branchId, doctorId, serviceId, pBooked],
      );
    });

    const s = await startSession(db, users.owner, tenantId, { doctorId, branchId });
    session = s.id;

    // Two more arrivals so the over-run reports a non-zero "will be delayed" count.
    await addWalkin(db, users.owner, tenantId, session, { name: "Walk A", phone: WALKIN_A, skipOtp: false, serviceId, placement: "end" });
    await addWalkin(db, users.owner, tenantId, session, { name: "Walk B", phone: WALKIN_B, skipOtp: false, serviceId, placement: "end" });
  });

  afterAll(async () => {
    await withTenantTx((c) => c.query("delete from tenants where id = $1", [tenantId]));
    await pool.query("delete from patients where id = $1", [pBooked]);
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    for (const phone of [WALKIN_A, WALKIN_B]) {
      const pat = await pool.query<{ patient_id: string }>("select patient_id from patient_phones where phone_e164 = $1", [phone]);
      const usr = await pool.query<{ user_id: string }>("select user_id from user_phones where phone_e164 = $1", [phone]);
      if (pat.rows.length) await pool.query("delete from patients where id = any($1::uuid[])", [pat.rows.map((r) => r.patient_id)]);
      if (usr.rows.length) await pool.query("delete from users where id = any($1::uuid[])", [usr.rows.map((r) => r.user_id)]);
    }
    await pool.end();
  });

  it("a freshly-seated consultation is not yet over-run", async () => {
    await callNext(db, users.owner, tenantId, session); // seats ticket 1
    const queue = await getDoctorQueue(db, users.owner, tenantId, doctorId);
    expect(queue.overRun).toBeNull();
  });

  it("alerts reception + owner once the live consultation is >= 30 min over (never the doctor)", async () => {
    // Backdate the consultation start so it is 35 min past its 30-min expected end.
    await withTenantTx((c) =>
      c.query("update queue_entries set consultation_started_at = now() - interval '65 minutes' where session_doctor_id = $1 and lane = 'in_consultation'", [session]),
    );

    const asOwner = await getDoctorQueue(db, users.owner, tenantId, doctorId);
    expect(asOwner.overRun).not.toBeNull();
    expect(asOwner.overRun!.minutes).toBeGreaterThanOrEqual(30);
    expect(asOwner.overRun!.ticket).toBe("1");
    expect(asOwner.overRun!.waitingCount).toBe(2); // the two walk-ins still waiting

    const asReception = await getDoctorQueue(db, users.reception, tenantId, doctorId);
    expect(asReception.overRun).not.toBeNull();

    // Never the doctor — she's in the room with the patient.
    const asDoctor = await getDoctorQueue(db, users.doctorUser, tenantId, doctorId);
    expect(asDoctor.overRun).toBeNull();
  });

  it("the queue signature flips when the consultation crosses the over-run line", async () => {
    const ctx = await authorizeQueueStream(db, users.owner, tenantId, session);

    // Fresh start (under threshold) → one signature.
    await withTenantTx((c) =>
      c.query("update queue_entries set consultation_started_at = now() where session_doctor_id = $1 and lane = 'in_consultation'", [session]),
    );
    const before = await queueSignature(db, tenantId, session, ctx.doctorId, ctx.timezone, ctx.businessDate);

    // Cross the line → the over-run flag flips → the signature must differ (so a
    // healthy SSE pushes a `change` and the board refetches the alert).
    await withTenantTx((c) =>
      c.query("update queue_entries set consultation_started_at = now() - interval '65 minutes' where session_doctor_id = $1 and lane = 'in_consultation'", [session]),
    );
    const after = await queueSignature(db, tenantId, session, ctx.doctorId, ctx.timezone, ctx.businessDate);

    expect(after).not.toBe(before);
  });

  // CONSTANTS §13 — the patient-facing auto "running ~N min late" badge fires from
  // 5 min behind expected pace (vs the operator over-run alert at 30). It is the
  // same actual-vs-expected duration, surfaced read-only on the manage-link /
  // arrival page via `loadQueueSignals`.
  const signals = () => runWithTenant(db, tenantId, (tx) => loadQueueSignals(tx, tenantId, doctorId, "Africa/Cairo"));

  it("patient pace badge: a fresh consultation shows no late badge", async () => {
    await withTenantTx((c) =>
      c.query("update queue_entries set consultation_started_at = now() where session_doctor_id = $1 and lane = 'in_consultation'", [session]),
    );
    const s = await signals();
    expect(s.inSession).toBe(true);
    expect(s.nowServing).toBe(1);
    expect(s.paceLateMinutes).toBeNull();
  });

  it("patient pace badge: under 5 min over expected pace shows no badge", async () => {
    // 30-min service started 33 min ago → 3 min over (< 5) → no auto late badge.
    await withTenantTx((c) =>
      c.query("update queue_entries set consultation_started_at = now() - interval '33 minutes' where session_doctor_id = $1 and lane = 'in_consultation'", [session]),
    );
    const s = await signals();
    expect(s.paceLateMinutes).toBeNull();
  });

  it("patient pace badge: >= 5 min behind expected pace surfaces the auto late badge", async () => {
    // 30-min service started 45 min ago → ~15 min over → >= 5 → auto late badge.
    await withTenantTx((c) =>
      c.query("update queue_entries set consultation_started_at = now() - interval '45 minutes' where session_doctor_id = $1 and lane = 'in_consultation'", [session]),
    );
    const s = await signals();
    expect(s.paceLateMinutes).not.toBeNull();
    expect(s.paceLateMinutes!).toBeGreaterThanOrEqual(5);
    expect(s.paceLateMinutes!).toBeGreaterThanOrEqual(14); // ~15 min over
  });
});
