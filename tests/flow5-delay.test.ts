import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDb } from "../src/db/client.js";
import { runWithTenant } from "../src/db/tenant.js";
import { addDelayBroadcast, addWalkin, callNext } from "../src/queue/service.js";
import { loadQueueSignals } from "../src/queue/signals.js";
import { startSession } from "../src/sessions/service.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

// The skip-OTP walk-in is created on the fly by the service (account-by-phone);
// cleaned up by phone.
const WALKIN_SKIP = "+201155593001";

describeWithDb("Flow 5 · S4/S6 — delay broadcast + live queue signals", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const tenantId = randomUUID();
  const branchId = randomUUID();
  const doctorId = randomUUID(); // owned by doctorUser
  const serviceId = randomUUID();

  const patients = {
    pBooked: randomUUID(), // verified phone — gets the broadcast on a paid tier
  };
  const users = {
    owner: randomUUID(),
    doctorUser: randomUUID(),
    outsider: randomUUID(),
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
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `D ${role}`]);
    }
    await pool.query("insert into patients (id, display_name) values ($1, $2)", [patients.pBooked, "DP booked"]);
    // A VERIFIED primary phone — the noise law lets this one be auto-messaged.
    await pool.query("insert into patient_phones (patient_id, phone_e164, is_primary, verified_at) values ($1,$2,true, now())", [patients.pBooked, "+201155593010"]);

    await withTenantTx(async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key, timezone) values ($1, $2, $3, 'pro', 'Africa/Cairo')", [tenantId, `d-${tenantId.slice(0, 8)}`, "Delay Clinic"]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,'owner','active')", [tenantId, users.owner]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,'doctor','active')", [tenantId, users.doctorUser]);
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1,$2,'Main','Cairo','1 St',true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1,$2,$3,'dr-d1','Dr Delay','Dentistry')", [doctorId, tenantId, users.doctorUser]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1,$2,'Checkup',30,200)", [serviceId, tenantId]);
      // A booked + checked-in patient at 09:00 today (waiting in the queue, ticket 1).
      await c.query(
        `insert into appointments (tenant_id, branch_id, doctor_id, service_id, patient_id, source, state, starts_at, ends_at, ticket_number)
         values ($1,$2,$3,$4,$5,'patient_online','CheckedIn',
           (((now() AT TIME ZONE 'Africa/Cairo')::date + '09:00'::time) AT TIME ZONE 'Africa/Cairo'),
           (((now() AT TIME ZONE 'Africa/Cairo')::date + '09:00'::time) AT TIME ZONE 'Africa/Cairo') + interval '30 minutes', 1)`,
        [tenantId, branchId, doctorId, serviceId, patients.pBooked],
      );
    });

    const s = await startSession(db, users.owner, tenantId, { doctorId, branchId });
    session = s.id;

    // A skip-OTP walk-in joins the queue with an UNVERIFIED number.
    await addWalkin(db, users.owner, tenantId, session, { name: "Walk Unv", phone: WALKIN_SKIP, skipOtp: true, serviceId, placement: "end" });
  });

  afterAll(async () => {
    await withTenantTx((c) => c.query("delete from tenants where id = $1", [tenantId]));
    await pool.query("delete from patients where id = any($1::uuid[])", [Object.values(patients)]);
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    const pat = await pool.query<{ patient_id: string }>("select patient_id from patient_phones where phone_e164 = $1", [WALKIN_SKIP]);
    const usr = await pool.query<{ user_id: string }>("select user_id from user_phones where phone_e164 = $1", [WALKIN_SKIP]);
    if (pat.rows.length) await pool.query("delete from patients where id = any($1::uuid[])", [pat.rows.map((r) => r.patient_id)]);
    if (usr.rows.length) await pool.query("delete from users where id = any($1::uuid[])", [usr.rows.map((r) => r.user_id)]);
    await pool.end();
  });

  describe("broadcast", () => {
    it("messages only verified waiting patients (skip-OTP walk-in is never messaged — §0 noise law)", async () => {
      const result = await addDelayBroadcast(db, users.owner, tenantId, session, 45);

      expect(result.delayMinutes).toBe(45);
      // Both waiting patients have a phone (the queue impact)…
      expect(result.affectedCount).toBe(2);
      // …but only the verified, booked one is auto-messaged on a paid tier.
      expect(result.messagedCount).toBe(1);
      expect(result.automationEnabled).toBe(true);
      const notified = result.recipients.filter((r) => r.notified);
      expect(notified).toHaveLength(1);

      // Exactly one delay ledger row, queued, for the verified booked patient.
      const messages = await withTenantTx((c) =>
        c.query<{ count: string }>(
          "select count(*)::int as count from notification_messages where tenant_id = $1 and template_key = 'appointment_delayed' and status = 'queued'",
          [tenantId],
        ),
      );
      expect(Number(messages.rows[0]!.count)).toBe(1);

      // The unverified walk-in number has NO delay message of any status.
      const toWalkin = await withTenantTx((c) =>
        c.query<{ count: string }>("select count(*)::int as count from notification_messages where tenant_id = $1 and recipient_phone = $2", [tenantId, WALKIN_SKIP]),
      );
      expect(Number(toWalkin.rows[0]!.count)).toBe(0);

      // A delay_broadcast queue_event carries the live delay magnitude.
      const event = await withTenantTx((c) =>
        c.query<{ delay: string }>(
          "select metadata->>'delay_minutes' as delay from queue_events where session_doctor_id = $1 and event_type = 'delay_broadcast' order by created_at desc limit 1",
          [session],
        ),
      );
      expect(event.rows[0]!.delay).toBe("45");

      // Every broadcast is audit-logged.
      const audit = await withTenantTx((c) =>
        c.query<{ count: string }>("select count(*)::int as count from audit_logs where tenant_id = $1 and action = 'delay.broadcast'", [tenantId]),
      );
      expect(Number(audit.rows[0]!.count)).toBeGreaterThanOrEqual(1);
    });

    it("a non-member gets 404 (no cross-tenant leak)", async () => {
      await expect(addDelayBroadcast(db, users.outsider, tenantId, session, 30)).rejects.toMatchObject({ status: 404 });
    });

    it("an out-of-range delay is rejected (422)", async () => {
      await expect(addDelayBroadcast(db, users.owner, tenantId, session, 0)).rejects.toMatchObject({ status: 422, code: "validation_error" });
      await expect(addDelayBroadcast(db, users.owner, tenantId, session, 999)).rejects.toMatchObject({ status: 422 });
    });
  });

  describe("live queue signals (patient-facing)", () => {
    it("exposes the live delay and the now-serving ticket once a patient is seated", async () => {
      // Seat the front patient into consultation.
      await callNext(db, users.owner, tenantId, session);

      const signals = await runWithTenant(db, tenantId, (tx) => loadQueueSignals(tx, tenantId, doctorId, "Africa/Cairo"));
      expect(signals.inSession).toBe(true);
      expect(signals.nowServing).not.toBeNull(); // someone is in the room
      expect(signals.delayMinutes).toBe(45); // the broadcast is the session's live delay
    });
  });
});
