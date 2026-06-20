import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getDoctorSlots } from "../src/bookings/service.js";
import { createDb } from "../src/db/client.js";
import {
  createAvailabilityException,
  createClosure,
  deleteAvailabilityException,
  deleteClosure,
  getSchedule,
  updateAvailabilityRule,
} from "../src/schedule/service.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

describeWithDb("Flow 6 — schedule & closures + the two-case rule (S4)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const tenantId = randomUUID();
  const branchId = randomUUID();
  const doctorAId = randomUUID(); // owned by the doctor user
  const doctorBId = randomUUID();
  const serviceId = randomUUID();

  const users = { owner: randomUUID(), manager: randomUUID(), reception: randomUUID(), doctor: randomUUID(), pu1: randomUUID(), pu2: randomUUID() };
  const pBooked = randomUUID(); // reminders ON (default)
  const pOptOut = randomUUID(); // reminders OFF → manual call on bulk cancel

  // Clinic-local date strings (YYYY-MM-DD) + booked instants (UTC), DST-safe in SQL.
  type Targets = { freeDate: string; freeDate2: string; reqDate: string; execDate: string; closureDate: string; reqAppt: string; execAppt: string; cA: string; cB: string };
  let t!: Targets;
  const appt = { req: randomUUID(), exec: randomUUID(), cA: randomUUID(), cB: randomUUID() };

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
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `F6S ${role}`]);
    }

    await withTenantTx(async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, $3, 'pro')", [tenantId, `f6s4-${tenantId.slice(0, 8)}`, "F6 Schedule"]);
      for (const role of ["owner", "manager", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1, $2, 'Main', 'Cairo', '1 St', true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1, $2, $3, 'dr-a', 'Dr A', 'Dermatology')", [doctorAId, tenantId, users.doctor]);
      await c.query("insert into doctors (id, tenant_id, slug, display_name, specialty) values ($1, $2, 'dr-b', 'Dr B', 'Dermatology')", [doctorBId, tenantId]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1, $2, 'Consult', 30, 200)", [serviceId, tenantId]);
      await c.query("insert into doctor_services (tenant_id, doctor_id, service_id) values ($1, $2, $3), ($1, $4, $3)", [tenantId, doctorAId, serviceId, doctorBId]);

      for (const docId of [doctorAId, doctorBId]) {
        for (let dow = 0; dow < 7; dow++) {
          await c.query(
            `insert into availability_rules (tenant_id, doctor_id, branch_id, day_of_week, start_time, end_time, slot_duration_minutes)
             values ($1, $2, $3, $4, '10:00', '16:00', 30)`,
            [tenantId, docId, branchId, dow],
          );
        }
      }

      // Two patients with verified phones; pOptOut has reminders OFF.
      await c.query("insert into patients (id, primary_user_id, display_name) values ($1, $2, 'Booked Patient')", [pBooked, users.pu1]);
      await c.query("insert into patient_phones (patient_id, phone_e164, is_primary, verified_at) values ($1, '+201005551001', true, now())", [pBooked]);
      await c.query("insert into patients (id, primary_user_id, display_name) values ($1, $2, 'OptOut Patient')", [pOptOut, users.pu2]);
      await c.query("insert into patient_phones (patient_id, phone_e164, is_primary, verified_at) values ($1, '+201005551002', true, now())", [pOptOut]);
      await c.query("insert into patient_clinic_profiles (tenant_id, patient_id, reminders_enabled) values ($1, $2, false)", [tenantId, pOptOut]);

      // Dates (clinic-local) + booked instants.
      const day = (off: number) => `((now() at time zone 'Africa/Cairo')::date + ${off})`;
      const local = (off: number, time: string) => `(((now() at time zone 'Africa/Cairo')::date + ${off} + time '${time}') at time zone 'Africa/Cairo')`;
      const r = await c.query(`select
        to_char(${day(8)}, 'YYYY-MM-DD') as "freeDate",
        to_char(${day(9)}, 'YYYY-MM-DD') as "freeDate2",
        to_char(${day(10)}, 'YYYY-MM-DD') as "reqDate",
        to_char(${day(11)}, 'YYYY-MM-DD') as "execDate",
        to_char(${day(12)}, 'YYYY-MM-DD') as "closureDate",
        ${local(10, "10:30")} as "reqAppt",
        ${local(11, "10:30")} as "execAppt",
        ${local(12, "10:30")} as "cA",
        ${local(12, "11:00")} as "cB"`);
      const row = r.rows[0] as Record<string, string>;
      const iso = (v: string) => new Date(v).toISOString();
      t = {
        freeDate: row.freeDate!,
        freeDate2: row.freeDate2!,
        reqDate: row.reqDate!,
        execDate: row.execDate!,
        closureDate: row.closureDate!,
        reqAppt: iso(row.reqAppt!),
        execAppt: iso(row.execAppt!),
        cA: iso(row.cA!),
        cB: iso(row.cB!),
      };

      // Seed confirmed appointments the schedule changes will strand.
      const insertAppt = (id: string, docId: string, patientId: string, guardian: string, startIso: string, ticket: number) =>
        c.query(
          `insert into appointments (id, tenant_id, branch_id, doctor_id, service_id, patient_id, guardian_user_id, source, state, starts_at, ends_at, ticket_number, price_snapshot_egp)
           values ($1, $2, $3, $4, $5, $6, $7, 'patient_online', 'Confirmed', $8::timestamptz, $8::timestamptz + interval '30 minutes', $9, 200)`,
          [id, tenantId, branchId, docId, serviceId, patientId, guardian, startIso, ticket],
        );
      await insertAppt(appt.req, doctorAId, pBooked, users.pu1, t.reqAppt, 1);
      await insertAppt(appt.exec, doctorAId, pBooked, users.pu1, t.execAppt, 1);
      await insertAppt(appt.cA, doctorAId, pBooked, users.pu1, t.cA, 1);
      await insertAppt(appt.cB, doctorBId, pOptOut, users.pu2, t.cB, 2);
    });
  });

  afterAll(async () => {
    await withTenantTx((c) => c.query("delete from tenants where id = $1", [tenantId]));
    await pool.query("delete from patients where id = any($1::uuid[])", [[pBooked, pOptOut]]);
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  const activeAppt = (id: string) => withTenantTx((c) => c.query<{ state: string }>("select state from appointments where id = $1", [id])).then((r) => r.rows[0]?.state);
  const countExceptions = (date: string) =>
    withTenantTx((c) => c.query<{ n: number }>("select count(*)::int n from availability_exceptions where doctor_id = $1 and exception_date = $2::date", [doctorAId, date])).then((r) => Number(r.rows[0]!.n));
  const countRequests = () =>
    withTenantTx((c) => c.query<{ n: number }>("select count(*)::int n from operator_requests where tenant_id = $1 and status = 'pending'", [tenantId])).then((r) => Number(r.rows[0]!.n));

  /* --------------------------------- read --------------------------------- */

  it("returns a doctor's weekly hours, clinic closures, and booking rules", async () => {
    const schedule = await getSchedule(db, users.owner, tenantId, doctorAId);
    expect(schedule.doctor_id).toBe(doctorAId);
    expect(schedule.weekly.length).toBe(7); // every day-of-week, one branch
    expect(schedule.weekly[0]!.start_time).toBe("10:00");
    expect(schedule.booking_rules).toEqual({ lead_time_minutes: 30, cancel_cutoff_minutes: 120 });
  });

  it("scopes a doctor to her OWN schedule (ignores a passed doctor_id)", async () => {
    const schedule = await getSchedule(db, users.doctor, tenantId, doctorBId);
    expect(schedule.doctor_id).toBe(doctorAId); // forced to own, not doctor B
  });

  /* --------------------------- weekly rule edit (A) --------------------------- */

  it("owner edits a weekly rule instantly (Category A); reception cannot", async () => {
    const schedule = await getSchedule(db, users.owner, tenantId, doctorAId);
    const ruleId = schedule.weekly[0]!.id;
    const { rule } = await updateAvailabilityRule(db, users.owner, tenantId, ruleId, { startTime: "11:00" });
    expect(rule.start_time).toBe("11:00");
    await updateAvailabilityRule(db, users.doctor, tenantId, ruleId, { startTime: "10:00" }); // own doctor — allowed, restore
    await expect(updateAvailabilityRule(db, users.reception, tenantId, ruleId, { startTime: "12:00" })).rejects.toMatchObject({ status: 403 });
  });

  /* --------------------- exceptions — the two-case rule --------------------- */

  it("CASE 1: a doctor blocks a FREE date instantly & silently (Category A)", async () => {
    const result = await createAvailabilityException(db, users.doctor, tenantId, doctorAId, { exceptionDate: t.freeDate, kind: "day_off" });
    expect(result.mode).toBe("applied");
    expect(result.affected).toBe(0);
    expect(await countExceptions(t.freeDate)).toBe(1);
  });

  it("the slot engine then offers NO slots on that blocked date, and again after un-blocking", async () => {
    const blocked = await getDoctorSlots(db, users.owner, tenantId, doctorAId, { day: t.freeDate, serviceId });
    expect(blocked.slots.length).toBe(0);
    // remove the day_off → the date re-opens
    const exc = await withTenantTx((c) => c.query<{ id: string }>("select id from availability_exceptions where doctor_id = $1 and exception_date = $2::date", [doctorAId, t.freeDate]));
    await deleteAvailabilityException(db, users.owner, tenantId, exc.rows[0]!.id);
    const reopened = await getDoctorSlots(db, users.owner, tenantId, doctorAId, { day: t.freeDate, serviceId });
    expect(reopened.slots.length).toBeGreaterThan(0);
  });

  it("CASE 2 (doctor): a block over BOOKED dates becomes a REQUEST — booking untouched, no exception applied", async () => {
    const before = await countRequests();
    const result = await createAvailabilityException(db, users.doctor, tenantId, doctorAId, { exceptionDate: t.reqDate, kind: "day_off" });
    expect(result.mode).toBe("requested");
    expect(result.affected).toBe(1);
    expect(result.request_id).toBeTruthy();
    expect(await countRequests()).toBe(before + 1);
    expect(await countExceptions(t.reqDate)).toBe(0); // NOT applied — manager executes later
    expect(await activeAppt(appt.req)).toBe("Confirmed"); // booking still live
  });

  it("CASE 2 (owner): executing over a booked date applies the block AND cancels the booking with one message", async () => {
    const result = await createAvailabilityException(db, users.owner, tenantId, doctorAId, { exceptionDate: t.execDate, kind: "day_off" });
    expect(result.mode).toBe("executed");
    expect(result.affected).toBe(1);
    expect(result.cancelled).toBe(1);
    expect(result.messaged).toBe(1); // pBooked is verified + reminders on, pro tier
    expect(await countExceptions(t.execDate)).toBe(1);
    expect(await activeAppt(appt.exec)).toBe("CancelledByClinic");
    const led = await withTenantTx((c) => c.query<{ n: number }>("select count(*)::int n from notification_messages where appointment_id = $1", [appt.exec]));
    expect(Number(led.rows[0]!.n)).toBe(1);
  });

  it("a doctor cannot touch a PEER's schedule (403); reception cannot block at all (403)", async () => {
    await expect(createAvailabilityException(db, users.doctor, tenantId, doctorBId, { exceptionDate: t.freeDate, kind: "day_off" })).rejects.toMatchObject({ status: 403 });
    await expect(createAvailabilityException(db, users.reception, tenantId, doctorAId, { exceptionDate: t.freeDate, kind: "day_off" })).rejects.toMatchObject({ status: 403 });
  });

  /* ------------------------------- closures ------------------------------- */

  it("a clinic closure (owner) cancels affected bookings across ALL doctors; opted-out patients are left for a manual call", async () => {
    const result = await createClosure(db, users.owner, tenantId, { startsOn: t.closureDate, endsOn: t.closureDate });
    expect(result.mode).toBe("executed");
    expect(result.affected).toBe(2); // doctor A (pBooked) + doctor B (pOptOut)
    expect(result.cancelled).toBe(2);
    expect(result.messaged).toBe(1); // pBooked messaged
    expect(result.manual).toBe(1); // pOptOut opted out → manual
    expect(await activeAppt(appt.cA)).toBe("CancelledByClinic");
    expect(await activeAppt(appt.cB)).toBe("CancelledByClinic");
    // the closed date now offers no slots
    const slots = await getDoctorSlots(db, users.owner, tenantId, doctorAId, { day: t.closureDate, serviceId });
    expect(slots.slots.length).toBe(0);
  });

  it("only owner/manager declare closures — reception and doctor get 403", async () => {
    await expect(createClosure(db, users.reception, tenantId, { startsOn: t.freeDate, endsOn: t.freeDate })).rejects.toMatchObject({ status: 403 });
    await expect(createClosure(db, users.doctor, tenantId, { startsOn: t.freeDate, endsOn: t.freeDate })).rejects.toMatchObject({ status: 403 });
  });

  it("blocks a multi-day vacation RANGE in one call (one exception row per date)", async () => {
    const result = await createAvailabilityException(db, users.owner, tenantId, doctorAId, { exceptionDate: t.freeDate, endDate: t.freeDate2, kind: "day_off" });
    expect(result.mode).toBe("applied");
    expect(result.exception_ids!.length).toBe(2); // two dates × one branch
    expect(await countExceptions(t.freeDate)).toBe(1);
    expect(await countExceptions(t.freeDate2)).toBe(1);
    const d1 = await getDoctorSlots(db, users.owner, tenantId, doctorAId, { day: t.freeDate, serviceId });
    const d2 = await getDoctorSlots(db, users.owner, tenantId, doctorAId, { day: t.freeDate2, serviceId });
    expect(d1.slots.length).toBe(0);
    expect(d2.slots.length).toBe(0);
    for (const id of result.exception_ids!) await deleteAvailabilityException(db, users.owner, tenantId, id);
  });

  it("a manager can declare a closure over a free date (applied), then remove it", async () => {
    const result = await createClosure(db, users.manager, tenantId, { startsOn: t.freeDate, endsOn: t.freeDate });
    expect(result.mode).toBe("applied");
    expect(result.affected).toBe(0);
    expect(result.closure_id).toBeTruthy();
    await deleteClosure(db, users.manager, tenantId, result.closure_id!);
    const slots = await getDoctorSlots(db, users.owner, tenantId, doctorAId, { day: t.freeDate, serviceId });
    expect(slots.slots.length).toBeGreaterThan(0); // re-opened
  });
});
