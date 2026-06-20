import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDb } from "../src/db/client.js";
import { addWalkin, callNext, getDoctorQueue } from "../src/queue/service.js";
import { startSession } from "../src/sessions/service.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

// Walk-in identities are created on the fly by the service (account-by-phone),
// so we drive them through known phone numbers and clean them up by phone.
const WALKIN_END = "+201155592001";
const WALKIN_SKIP = "+201155592002";
const WALKIN_GAP = "+201155592003";
const WALKIN_PHONES = [WALKIN_END, WALKIN_SKIP, WALKIN_GAP];

describeWithDb("Flow 5 · S3 — walk-ins", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const tenantId = randomUUID();
  const branchId = randomUUID();
  const doctorId = randomUUID(); // owned by doctorUser
  const serviceId = randomUUID();

  const patients = {
    pArrived: randomUUID(), // a booked, checked-in patient (queue head)
    pNow: randomUUID(), // a booking that spans "now" (overlap-with-walk-in proof)
  };

  const users = {
    owner: randomUUID(),
    reception: randomUUID(),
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

  function rowByName<T extends { patientName: string }>(rows: T[], name: string): T | undefined {
    return rows.find((r) => r.patientName === name);
  }

  beforeAll(async () => {
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `S3 ${role}`]);
    }
    let i = 0;
    for (const [key, id] of Object.entries(patients)) {
      await pool.query("insert into patients (id, display_name) values ($1, $2)", [id, `WP ${key}`]);
      await pool.query("insert into patient_phones (patient_id, phone_e164, is_primary) values ($1,$2,true)", [id, `+2011555004${String(i).padStart(2, "0")}`]);
      i += 1;
    }

    await withTenantTx(async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key, timezone) values ($1, $2, $3, 'pro', 'Africa/Cairo')", [tenantId, `s3-${tenantId.slice(0, 8)}`, "S3 Clinic"]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,'owner','active')", [tenantId, users.owner]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,'reception','active')", [tenantId, users.reception]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,'doctor','active')", [tenantId, users.doctorUser]);
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1,$2,'Main','Cairo','1 St',true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1,$2,$3,'dr-w1','Dr Walk','Dentistry')", [doctorId, tenantId, users.doctorUser]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1,$2,'Checkup',30,200)", [serviceId, tenantId]);

      // A booked, checked-in patient at 9:00 (the queue head, ticket 1).
      await c.query(
        `insert into appointments (tenant_id, branch_id, doctor_id, service_id, patient_id, source, state, starts_at, ends_at, ticket_number)
         values ($1,$2,$3,$4,$5,'patient_online','CheckedIn',
           (((now() AT TIME ZONE 'Africa/Cairo')::date + '09:00'::time) AT TIME ZONE 'Africa/Cairo'),
           (((now() AT TIME ZONE 'Africa/Cairo')::date + '09:00'::time) AT TIME ZONE 'Africa/Cairo') + interval '30 minutes', 1)`,
        [tenantId, branchId, doctorId, serviceId, patients.pArrived],
      );
      // A booking whose [now, now+30) block straddles the clock — proves a
      // zero-duration walk-in inserted at now() never trips the per-doctor
      // range-overlap EXCLUDE constraint.
      await c.query(
        `insert into appointments (tenant_id, branch_id, doctor_id, service_id, patient_id, source, state, starts_at, ends_at, ticket_number)
         values ($1,$2,$3,$4,$5,'patient_online','Confirmed', now(), now() + interval '30 minutes', 2)`,
        [tenantId, branchId, doctorId, serviceId, patients.pNow],
      );
    });

    const s = await startSession(db, users.owner, tenantId, { doctorId, branchId });
    session = s.id;
  });

  afterAll(async () => {
    await withTenantTx((c) => c.query("delete from tenants where id = $1", [tenantId]));
    // Seeded identities.
    await pool.query("delete from patients where id = any($1::uuid[])", [Object.values(patients)]);
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    // Walk-in identities created by the service (looked up by phone).
    const pat = await pool.query<{ patient_id: string }>("select patient_id from patient_phones where phone_e164 = any($1::text[])", [WALKIN_PHONES]);
    const usr = await pool.query<{ user_id: string }>("select user_id from user_phones where phone_e164 = any($1::text[])", [WALKIN_PHONES]);
    if (pat.rows.length) await pool.query("delete from patients where id = any($1::uuid[])", [pat.rows.map((r) => r.patient_id)]);
    if (usr.rows.length) await pool.query("delete from users where id = any($1::uuid[])", [usr.rows.map((r) => r.user_id)]);
    await pool.end();
  });

  describe("add walk-in", () => {
    it("reception adds a walk-in to the end — arrived, verified, on the live board", async () => {
      const queue = await addWalkin(db, users.reception, tenantId, session, {
        name: "Walk End",
        phone: WALKIN_END,
        skipOtp: false,
        serviceId,
        placement: "end",
      });

      const row = rowByName(queue.rows, "Walk End");
      expect(row).toBeDefined();
      expect(row!.source).toBe("walkin");
      expect(row!.state).toBe("waiting");
      expect(row!.notArrived).toBe(false); // present at the desk
      expect(row!.unverifiedPhone).toBe(false); // verified at the desk
      expect(queue.rows[queue.rows.length - 1]!.id).toBe(row!.id); // last in line

      // Canonical appointment: a zero-duration, CheckedIn walk_in with a ticket.
      const appt = await withTenantTx((c) =>
        c.query<{ source: string; state: string; ticket_number: number; same_instant: boolean }>(
          `select a.source, a.state, a.ticket_number, (a.starts_at = a.ends_at) as same_instant
           from appointments a join queue_entries qe on qe.appointment_id = a.id
           where qe.id = $1`,
          [row!.id],
        ),
      );
      expect(appt.rows[0]!.source).toBe("walk_in");
      expect(appt.rows[0]!.state).toBe("CheckedIn");
      expect(appt.rows[0]!.ticket_number).not.toBeNull();
      expect(appt.rows[0]!.same_instant).toBe(true); // owns a position, not a time block

      // A 'verified' verification event (operator-verified at the desk).
      const verif = await withTenantTx((c) =>
        c.query<{ event_type: string }>(
          "select w.event_type from walkin_verification_events w join queue_entries qe on qe.appointment_id = w.appointment_id where qe.id = $1",
          [row!.id],
        ),
      );
      expect(verif.rows.map((r) => r.event_type)).toEqual(["verified"]);
    });

    it("skip-OTP walk-in stays unverified, is audit-logged, and messages nobody", async () => {
      const queue = await addWalkin(db, users.reception, tenantId, session, {
        name: "Walk Skip",
        phone: WALKIN_SKIP,
        skipOtp: true,
        serviceId,
        placement: "end",
      });

      const row = rowByName(queue.rows, "Walk Skip");
      expect(row).toBeDefined();
      expect(row!.unverifiedPhone).toBe(true);

      // skip_otp event present, no verified event.
      const verif = await withTenantTx((c) =>
        c.query<{ event_type: string }>(
          "select w.event_type from walkin_verification_events w join queue_entries qe on qe.appointment_id = w.appointment_id where qe.id = $1",
          [row!.id],
        ),
      );
      expect(verif.rows.map((r) => r.event_type)).toEqual(["skip_otp"]);

      // The number is stored UNVERIFIED.
      const phone = await withTenantTx((c) =>
        c.query<{ verified_at: string | null }>("select verified_at from patient_phones where phone_e164 = $1", [WALKIN_SKIP]),
      );
      expect(phone.rows[0]!.verified_at).toBeNull();

      // Every skip is audit-logged.
      const audit = await withTenantTx((c) =>
        c.query<{ count: string }>(
          "select count(*)::int as count from audit_logs where tenant_id = $1 and action = 'walkin.add' and (metadata->>'skipOtp') = 'true'",
          [tenantId],
        ),
      );
      expect(Number(audit.rows[0]!.count)).toBeGreaterThanOrEqual(1);

      // No message ever fires to a walk-in (and never to an unverified number).
      const messages = await withTenantTx((c) =>
        c.query<{ count: string }>("select count(*)::int as count from notification_messages where tenant_id = $1", [tenantId]),
      );
      expect(Number(messages.rows[0]!.count)).toBe(0);
    });

    it("'next gap' inserts after the in-consultation patient — never bumping the booked one", async () => {
      // Seat the booked, checked-in head into the room.
      await callNext(db, users.owner, tenantId, session);
      const seated = await getDoctorQueue(db, users.owner, tenantId, doctorId);
      const seatedConsult = seated.rows.find((r) => r.state === "in_consultation");
      expect(seatedConsult!.patientName).toBe("WP pArrived");
      expect(seatedConsult!.source).toBe("online"); // a booked patient, not a walk-in

      const queue = await addWalkin(db, users.reception, tenantId, session, {
        name: "Walk Gap",
        phone: WALKIN_GAP,
        skipOtp: false,
        serviceId,
        placement: "gap",
      });

      // The booked patient is still the one in consultation (never displaced);
      // the gap walk-in lands immediately behind it, ahead of the end-placed walk-ins.
      const consultIdx = queue.rows.findIndex((r) => r.state === "in_consultation");
      expect(queue.rows[consultIdx]!.patientName).toBe("WP pArrived");
      expect(queue.rows[consultIdx]!.source).toBe("online");
      expect(queue.rows[consultIdx + 1]!.patientName).toBe("Walk Gap");
    });
  });

  describe("RBAC + validation", () => {
    it("a doctor cannot add a walk-in (lacks walkin.add)", async () => {
      await expect(
        addWalkin(db, users.doctorUser, tenantId, session, { name: "Nope", phone: "+201155592099", skipOtp: false, serviceId, placement: "end" }),
      ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    });

    it("a non-member gets 404 (no cross-tenant leak)", async () => {
      await expect(
        addWalkin(db, users.outsider, tenantId, session, { name: "Nope", phone: "+201155592098", skipOtp: false, serviceId, placement: "end" }),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
    });

    it("an invalid phone is rejected (422)", async () => {
      await expect(
        addWalkin(db, users.reception, tenantId, session, { name: "Bad Phone", phone: "abc", skipOtp: false, serviceId, placement: "end" }),
      ).rejects.toMatchObject({ status: 422, code: "validation_error" });
    });

    it("an unknown service is rejected (404)", async () => {
      await expect(
        addWalkin(db, users.reception, tenantId, session, { name: "Bad Service", phone: "+201155592097", skipOtp: false, serviceId: randomUUID(), placement: "end" }),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
    });
  });
});
