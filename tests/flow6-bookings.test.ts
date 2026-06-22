import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  cancelBooking,
  checkInBooking,
  getBookingDetail,
  getDoctorSlots,
  listBookings,
  reassignBooking,
  rescheduleBooking,
} from "../src/bookings/service.js";
import { createDb } from "../src/db/client.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

describeWithDb("Flow 6 — bookings calendar + detail + patient-touch (S1/S2)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const tenantId = randomUUID();
  const branchId = randomUUID();
  const doctorAId = randomUUID(); // owned by the doctor user
  const doctorBId = randomUUID();
  const serviceId = randomUUID();

  const users = {
    owner: randomUUID(),
    manager: randomUUID(),
    reception: randomUUID(),
    doctor: randomUUID(),
  };

  const patients = { p1: randomUUID(), p2: randomUUID(), p3: randomUUID(), pDep: randomUUID() };
  // appointments seeded in beforeAll (ids stable so assertions can target them)
  const appts = {
    today: randomUUID(), // doctorA · p1 · Confirmed · noon today
    soon: randomUUID(), // doctorA · p2 · Confirmed · ~30 min from now (within cutoff)
    resched: randomUUID(), // doctorA · p3 · Confirmed · noon today (reschedule source)
    onB: randomUUID(), // doctorB · pDep · Confirmed · 3 days out (dependent flag)
    raSrc: randomUUID(), // doctorA · noon+5d (reassign source for the conflict test)
    raBlock: randomUUID(), // doctorB · noon+5d (blocks the reassign → 409)
  };

  let reschedTargetIso = "";

  async function withTenantTx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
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

  beforeAll(async () => {
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `F6 ${role}`]);
    }

    await withTenantTx(async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, $3, 'pro')", [tenantId, `f6b-${tenantId.slice(0, 8)}`, "F6 Bookings"]);
      for (const role of ["owner", "manager", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1, $2, 'Main', 'Cairo', '1 St', true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1, $2, $3, 'dr-a', 'Dr A', 'Dermatology')", [doctorAId, tenantId, users.doctor]);
      await c.query("insert into doctors (id, tenant_id, slug, display_name, specialty) values ($1, $2, 'dr-b', 'Dr B', 'Dermatology')", [doctorBId, tenantId]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1, $2, 'Consult', 30, 200)", [serviceId, tenantId]);
      await c.query("insert into doctor_services (tenant_id, doctor_id, service_id) values ($1, $2, $3), ($1, $4, $3)", [tenantId, doctorAId, serviceId, doctorBId]);

      // Availability for doctorA on the reschedule-target day-of-week (3 days out),
      // 10:00–16:00 clinic-local, 30-min grid → noon is a valid bookable slot.
      await c.query(
        `insert into availability_rules (tenant_id, doctor_id, branch_id, day_of_week, start_time, end_time, slot_duration_minutes)
         values ($1, $2, $3, EXTRACT(DOW FROM ((now() at time zone 'Africa/Cairo')::date + 3))::int, '10:00', '16:00', 30)`,
        [tenantId, doctorAId, branchId],
      );

      await c.query("insert into patients (id, display_name) values ($1,'Sara Ali'),($2,'Omar Nabil'),($3,'Mona Adel'),($4,'Tala Kid')", [patients.p1, patients.p2, patients.p3, patients.pDep]);
      await c.query("insert into patient_phones (patient_id, phone_e164, is_primary) values ($1,'+201001112233',true)", [patients.p1]);
      await c.query("insert into patient_phones (patient_id, phone_e164, is_primary) values ($1,'+201004445566',true)", [patients.p2]);
      await c.query("insert into patient_phones (patient_id, phone_e164, is_primary) values ($1,'+201007778899',true)", [patients.p3]);
      await c.query("insert into patient_phones (patient_id, phone_e164, is_primary) values ($1,'+201002223344',true)", [patients.pDep]);
      // pDep is a dependent of the owner — exercises the dependent flag.
      await c.query("insert into dependents (guardian_user_id, patient_id, relationship) values ($1,$2,'child')", [users.owner, patients.pDep]);

      const noonToday = "(date_trunc('day', now() at time zone 'Africa/Cairo') + interval '12 hours') at time zone 'Africa/Cairo'";
      const ins = (id: string, doctorId: string, patientId: string, startsExpr: string, durMin: number, ticket: number, source = "patient_online") =>
        c.query(
          `insert into appointments (id, tenant_id, branch_id, doctor_id, service_id, patient_id, source, state, starts_at, ends_at, ticket_number, price_snapshot_egp)
           values ($1,$2,$3,$4,$5,$6,$7,'Confirmed', ${startsExpr}, ${startsExpr} + make_interval(mins => ${durMin}), ${ticket}, 200)`,
          [id, tenantId, branchId, doctorId, serviceId, patientId, source],
        );

      await ins(appts.today, doctorAId, patients.p1, noonToday, 30, 1);
      await ins(appts.resched, doctorAId, patients.p3, `${noonToday} + interval '30 minutes'`, 30, 2);
      // appts.soon is a now()-relative appointment used only for doctor-agnostic
      // tests (search-by-phone, reception cancel). It lives on doctorB — who has no
      // appointment today — so its floating [now+30, now+60] window can never collide
      // with doctorA's fixed noon block under ex_appointments_active_range when the
      // suite runs ~11:00–12:00 Cairo (the two overlap on a shared doctor otherwise).
      await ins(appts.soon, doctorBId, patients.p2, "now() + interval '30 minutes'", 30, 3);
      await ins(appts.onB, doctorBId, patients.pDep, "((now() at time zone 'Africa/Cairo')::date + 3 + time '12:00') at time zone 'Africa/Cairo'", 30, 1, "operator_manual");
      // A same-time pair 5 days out: reassigning raSrc (doctorA) → doctorB collides with raBlock.
      const noon5d = "((now() at time zone 'Africa/Cairo')::date + 5 + time '12:00') at time zone 'Africa/Cairo'";
      await ins(appts.raSrc, doctorAId, patients.p1, noon5d, 30, 1);
      await ins(appts.raBlock, doctorBId, patients.p2, noon5d, 30, 2);

      const tgt = await c.query<{ ts: string }>("select (((now() at time zone 'Africa/Cairo')::date + 3 + time '12:00') at time zone 'Africa/Cairo') as ts");
      reschedTargetIso = new Date(tgt.rows[0]!.ts).toISOString();
    });
  });

  afterAll(async () => {
    await withTenantTx((c) => c.query("delete from tenants where id = $1", [tenantId]));
    await pool.query("delete from patients where id = any($1::uuid[])", [Object.values(patients)]);
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  const todayLocal = () => new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });

  /* ------------------------------- S1: calendar ------------------------------- */

  describe("S1 · listBookings", () => {
    it("returns today's bookings in the day window with callable phone for reception", async () => {
      const { bookings, can_see_phone } = await listBookings(db, users.reception, tenantId, { from: todayLocal(), to: todayLocal() });
      expect(can_see_phone).toBe(true);
      const ids = bookings.map((b) => b.id);
      expect(ids).toContain(appts.today);
      const t = bookings.find((b) => b.id === appts.today)!;
      expect(t.phone).toBe("+201001112233");
      expect(t.state).toBe("confirmed");
      expect(t.doctor_name).toBe("Dr A");
    });

    it("search by phone bypasses the date window (find-by-phone across all days)", async () => {
      const { bookings } = await listBookings(db, users.owner, tenantId, { search: "201004445566" });
      const ids = bookings.map((b) => b.id);
      expect(ids).toContain(appts.soon); // soon is +30min today; found via search regardless of window
    });

    it("flags a dependent booking", async () => {
      const { bookings } = await listBookings(db, users.owner, tenantId, { search: "Tala" });
      expect(bookings.find((b) => b.id === appts.onB)?.dependent).toBe(true);
    });

    it("scopes a doctor to her OWN bookings only", async () => {
      const { bookings } = await listBookings(db, users.doctor, tenantId, { search: "Tala" }); // Tala is on doctorB
      expect(bookings.map((b) => b.id)).not.toContain(appts.onB);
    });
  });

  /* ------------------------------- S2: detail -------------------------------- */

  describe("S2 · getBookingDetail", () => {
    it("returns the booking for reception", async () => {
      const b = await getBookingDetail(db, users.reception, tenantId, appts.today);
      expect(b.id).toBe(appts.today);
      expect(b.patient_name).toBe("Sara Ali");
    });

    it("404s when a doctor opens a peer's booking", async () => {
      await expect(getBookingDetail(db, users.doctor, tenantId, appts.onB)).rejects.toMatchObject({ status: 404 });
    });
  });

  /* ------------------------------- S2: check-in ------------------------------- */

  describe("S2 · checkIn", () => {
    it("reception checks a booking in (silent); doctor is forbidden", async () => {
      await expect(checkInBooking(db, users.doctor, tenantId, appts.today)).rejects.toMatchObject({ status: 403 });
      const { booking } = await checkInBooking(db, users.reception, tenantId, appts.today);
      expect(booking.state).toBe("checked_in");
      // Silent — no patient_touch ledger row for a check-in.
      const led = await withTenantTx((c) =>
        c.query("select count(*)::int n from notification_messages where appointment_id = $1 and category = 'patient_touch'", [appts.today]),
      );
      expect(Number((led.rows[0] as { n: number }).n)).toBe(0);
    });
  });

  /* ------------------------------- S2: cancel -------------------------------- */

  describe("S2 · cancel", () => {
    it("doctors cannot cancel (Round 29)", async () => {
      await expect(cancelBooking(db, users.doctor, tenantId, appts.soon)).rejects.toMatchObject({ status: 403 });
    });

    it("staff cancel bypasses the patient cutoff and fires exactly one patient-touch + audit", async () => {
      // appts.soon starts in ~30 min — well inside the 120-min patient cutoff.
      const { booking, patient_touch } = await cancelBooking(db, users.reception, tenantId, appts.soon);
      expect(booking.state).toBe("cancelled");
      expect(patient_touch.messaged).toBe(true); // 'pro' tier automates
      expect(patient_touch.credit_cost).toBe(1);

      const led = await withTenantTx((c) =>
        c.query("select count(*)::int n from notification_messages where appointment_id = $1 and category = 'patient_touch'", [appts.soon]),
      );
      expect(Number((led.rows[0] as { n: number }).n)).toBe(1);

      const audit = await withTenantTx((c) =>
        c.query<{ metadata: Record<string, unknown> }>("select metadata from audit_logs where action = 'booking.cancel' and target_id = $1", [appts.soon]),
      );
      expect(audit.rowCount).toBe(1);
      expect(audit.rows[0]!.metadata).toMatchObject({ category: "B_patient_touch" });
    });
  });

  /* ----------------------------- S2: reschedule ------------------------------ */

  describe("S2 · reschedule", () => {
    it("doctors cannot reschedule", async () => {
      await expect(rescheduleBooking(db, users.doctor, tenantId, appts.resched, reschedTargetIso)).rejects.toMatchObject({ status: 403 });
    });

    it("staff reschedule moves the booking and fires one patient-touch", async () => {
      const { booking, patient_touch } = await rescheduleBooking(db, users.reception, tenantId, appts.resched, reschedTargetIso);
      expect(booking.id).not.toBe(appts.resched); // a new appointment id
      expect(booking.state).toBe("confirmed");
      expect(patient_touch.messaged).toBe(true);

      const old = await withTenantTx((c) => c.query<{ state: string }>("select state from appointments where id = $1", [appts.resched]));
      expect(old.rows[0]!.state).toBe("Rescheduled");
    });
  });

  /* ------------------------------ S2: reassign ------------------------------- */

  describe("S2 · reassign", () => {
    it("doctors cannot reassign", async () => {
      await expect(reassignBooking(db, users.doctor, tenantId, appts.today, doctorBId)).rejects.toMatchObject({ status: 403 });
    });

    it("409 when the target doctor is already booked at that time", async () => {
      await expect(reassignBooking(db, users.reception, tenantId, appts.raSrc, doctorBId)).rejects.toMatchObject({ status: 409 });
    });

    it("staff reassign moves the booking to another (free) doctor and fires one patient-touch", async () => {
      const { booking } = await reassignBooking(db, users.reception, tenantId, appts.today, doctorBId);
      expect(booking.doctor_id).toBe(doctorBId); // appts.today is noon TODAY; doctorB is free then
      const led = await withTenantTx((c) =>
        c.query("select count(*)::int n from notification_messages where appointment_id = $1 and category = 'patient_touch'", [appts.today]),
      );
      expect(Number((led.rows[0] as { n: number }).n)).toBe(1);
    });
  });

  /* -------------------------------- S2: slots -------------------------------- */

  describe("S2 · getDoctorSlots", () => {
    it("returns bookable slots for the doctor on the availability day", async () => {
      const day = new Date(reschedTargetIso).toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
      const { slots } = await getDoctorSlots(db, users.reception, tenantId, doctorAId, { day, serviceId });
      expect(slots.length).toBeGreaterThan(0);
      expect(slots.every((s) => /^\d{2}:\d{2}$/.test(s.time_label))).toBe(true);
    });
  });
});
