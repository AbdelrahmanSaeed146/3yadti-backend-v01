import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createManualBooking, createOperatorHold, releaseOperatorHold } from "../src/bookings/service.js";
import type { Env } from "../src/config/env.js";
import { createDb } from "../src/db/client.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

// Manual booking mints a manage token via env.JWT_SECRET — that's all it needs.
const env = { JWT_SECRET: process.env.JWT_SECRET ?? "test-secret-key-1234567890" } as unknown as Env;

describeWithDb("Flow 6 — manual booking + operator holds (S3)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const tenantId = randomUUID();
  const branchId = randomUUID();
  const doctorAId = randomUUID(); // owned by the doctor user
  const doctorBId = randomUUID();
  const serviceId = randomUUID();

  const users = { owner: randomUUID(), reception: randomUUID(), doctor: randomUUID(), patientUser: randomUUID() };
  const pExisting = randomUUID(); // existing, verified-phone patient (guardian = patientUser)

  // Distinct bookable instants (all on the 30-min grid inside 10:00–16:00 Cairo-local).
  type Targets = { dochold: string; hold: string; book: string; e1: string; e2: string; e3: string; e4: string; pencil: string; displace: string };
  let t!: Targets;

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
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `F6H ${role}`]);
    }

    await withTenantTx(async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, $3, 'pro')", [tenantId, `f6h-${tenantId.slice(0, 8)}`, "F6 Holds"]);
      for (const role of ["owner", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1, $2, 'Main', 'Cairo', '1 St', true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1, $2, $3, 'dr-a', 'Dr A', 'Dermatology')", [doctorAId, tenantId, users.doctor]);
      await c.query("insert into doctors (id, tenant_id, slug, display_name, specialty) values ($1, $2, 'dr-b', 'Dr B', 'Dermatology')", [doctorBId, tenantId]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1, $2, 'Consult', 30, 200)", [serviceId, tenantId]);
      await c.query("insert into doctor_services (tenant_id, doctor_id, service_id) values ($1, $2, $3), ($1, $4, $3)", [tenantId, doctorAId, serviceId, doctorBId]);

      // Both doctors available every day-of-week 10:00–16:00, 30-min grid.
      for (const docId of [doctorAId, doctorBId]) {
        for (let dow = 0; dow < 7; dow++) {
          await c.query(
            `insert into availability_rules (tenant_id, doctor_id, branch_id, day_of_week, start_time, end_time, slot_duration_minutes)
             values ($1, $2, $3, $4, '10:00', '16:00', 30)`,
            [tenantId, docId, branchId, dow],
          );
        }
      }

      // An existing patient with a VERIFIED phone (a prior real booking would have verified it).
      await c.query("insert into patients (id, primary_user_id, display_name) values ($1, $2, 'Hala Existing')", [pExisting, users.patientUser]);
      await c.query("insert into patient_phones (patient_id, phone_e164, is_primary, verified_at) values ($1, '+201005550001', true, now())", [pExisting]);

      // Compute the target instants (clinic-local → UTC, DST-safe in SQL).
      const local = (off: number, time: string) => `(((now() at time zone 'Africa/Cairo')::date + ${off} + time '${time}') at time zone 'Africa/Cairo')`;
      const r = await c.query<Targets>(`select
        ${local(3, "10:30")} as dochold,
        ${local(3, "11:00")} as hold,
        ${local(3, "12:00")} as book,
        ${local(3, "12:30")} as e1,
        ${local(3, "13:00")} as e2,
        ${local(3, "13:30")} as e3,
        ${local(3, "14:30")} as e4,
        ${local(3, "15:00")} as pencil,
        ${local(4, "11:00")} as displace`);
      const row = r.rows[0]!;
      const iso = (v: string) => new Date(v).toISOString();
      t = {
        dochold: iso(row.dochold),
        hold: iso(row.hold),
        book: iso(row.book),
        e1: iso(row.e1),
        e2: iso(row.e2),
        e3: iso(row.e3),
        e4: iso(row.e4),
        pencil: iso(row.pencil),
        displace: iso(row.displace),
      };
    });
  });

  afterAll(async () => {
    // Tenant delete cascades all tenant-scoped rows (appointments, holds, slots,
    // memberships, clinic profiles, consents, notifications).
    await withTenantTx((c) => c.query("delete from tenants where id = $1", [tenantId]));
    // Global rows: the seeded patient + the patients/users minted for new manual
    // numbers (phones +2017770xxxx). Delete patients first (cascades their phones),
    // then the seeded + new-number users.
    await pool.query("delete from patients where id = $1 or id in (select patient_id from patient_phones where phone_e164 like '+2017770%')", [pExisting]);
    await pool.query("delete from users where id = any($1::uuid[]) or id in (select user_id from user_phones where phone_e164 like '+2017770%')", [Object.values(users)]);
    await pool.end();
  });

  const newPatient = (name: string, dependent = false) => ({ kind: "new" as const, name, dob: "1990-01-01", gender: "female", dependent });

  /* ------------------------------- operator holds ------------------------------ */

  describe("operator holds", () => {
    let holdId = "";

    it("reception holds a free slot; a second operator sees it as already held", async () => {
      const { hold } = await createOperatorHold(db, users.reception, tenantId, { doctorId: doctorAId, branchId, serviceId, startsAt: t.hold });
      expect(hold.hold_type).toBe("operator");
      expect(hold.id).toBeTruthy();
      holdId = hold.id;

      await expect(
        createOperatorHold(db, users.owner, tenantId, { doctorId: doctorAId, branchId, serviceId, startsAt: t.hold }),
      ).rejects.toMatchObject({ status: 409 });
    });

    it("releasing the hold frees the slot for another operator", async () => {
      const { released } = await releaseOperatorHold(db, users.reception, tenantId, holdId);
      expect(released).toBe(true);
      const { hold } = await createOperatorHold(db, users.owner, tenantId, { doctorId: doctorAId, branchId, serviceId, startsAt: t.hold });
      expect(hold.hold_type).toBe("operator");
      await releaseOperatorHold(db, users.owner, tenantId, hold.id); // tidy up
    });

    it("a patient pencil-hold beats an operator hold (CONSTANTS §8)", async () => {
      // Drop an active patient pencil-hold straight onto the slot, then try to hold it.
      await withTenantTx((c) =>
        c.query(
          `insert into appointment_holds (tenant_id, doctor_id, branch_id, service_id, hold_type, starts_at, ends_at, expires_at)
           values ($1, $2, $3, $4, 'patient_pencil', $5::timestamptz, $5::timestamptz + interval '30 minutes', now() + interval '10 minutes')`,
          [tenantId, doctorAId, branchId, serviceId, t.pencil],
        ),
      );
      await expect(
        createOperatorHold(db, users.reception, tenantId, { doctorId: doctorAId, branchId, serviceId, startsAt: t.pencil }),
      ).rejects.toMatchObject({ status: 409 });
    });

    it("a doctor may hold her own slot (hold.create_release is granted to doctors)", async () => {
      const { hold } = await createOperatorHold(db, users.doctor, tenantId, { doctorId: doctorAId, branchId, serviceId, startsAt: t.dochold });
      expect(hold.hold_type).toBe("operator");
      await releaseOperatorHold(db, users.doctor, tenantId, hold.id);
    });
  });

  /* ------------------------------- manual booking ------------------------------ */

  describe("manual booking", () => {
    it("a doctor cannot create a manual booking (Round 29 — doctors never book)", async () => {
      await expect(
        createManualBooking(db, env, users.doctor, tenantId, {
          doctorId: doctorAId,
          branchId,
          serviceId,
          startsAt: t.book,
          phone: "+201777000001",
          patient: newPatient("Walk Phone"),
        }),
      ).rejects.toMatchObject({ status: 403 });
    });

    it("books a NEW number without messaging it (unverified — §0 noise law)", async () => {
      const { booking, patient_touch } = await createManualBooking(db, env, users.reception, tenantId, {
        doctorId: doctorAId,
        branchId,
        serviceId,
        startsAt: t.book,
        phone: "+201777000001",
        patient: newPatient("New Caller"),
      });
      expect(booking.state).toBe("confirmed");
      expect(booking.source).toBe("phone"); // operator_manual → phone
      expect(booking.ref).toBeTruthy();
      expect(patient_touch.messaged).toBe(false); // unverified number — nothing sent

      const led = await withTenantTx((c) =>
        c.query("select count(*)::int n from notification_messages where appointment_id = $1", [booking.id]),
      );
      expect(Number((led.rows[0] as { n: number }).n)).toBe(0);

      const ph = await pool.query<{ verified_at: string | null }>("select verified_at from patient_phones where phone_e164 = '+201777000001'");
      expect(ph.rows[0]!.verified_at).toBeNull();
    });

    it("books an EXISTING verified patient and sends exactly one confirmation", async () => {
      const { booking, patient_touch } = await createManualBooking(db, env, users.reception, tenantId, {
        doctorId: doctorAId,
        branchId,
        serviceId,
        startsAt: t.e1,
        phone: "+201005550001",
        patient: { kind: "existing", patientId: pExisting },
      });
      expect(booking.patient_name).toBe("Hala Existing");
      expect(patient_touch.messaged).toBe(true); // pro tier + verified number
      expect(patient_touch.credit_cost).toBe(1);

      const led = await withTenantTx((c) =>
        c.query("select count(*)::int n, max(category) c from notification_messages where appointment_id = $1", [booking.id]),
      );
      expect(Number((led.rows[0] as { n: number }).n)).toBe(1);
      expect((led.rows[0] as { c: string }).c).toBe("service");
    });

    it("rejects a per-person overlap (one person can't be in two places)", async () => {
      // pExisting already holds e1 on doctor A; booking the same time on doctor B overlaps.
      await expect(
        createManualBooking(db, env, users.reception, tenantId, {
          doctorId: doctorBId,
          branchId,
          serviceId,
          startsAt: t.e1,
          phone: "+201005550001",
          patient: { kind: "existing", patientId: pExisting },
        }),
      ).rejects.toMatchObject({ status: 422 });
    });

    it("enforces the anti-hoarding cap (4th active booking that day)", async () => {
      // pExisting already has e1; add e2 + e3 → 3 active that day, then e4 trips the cap.
      for (const startsAt of [t.e2, t.e3]) {
        await createManualBooking(db, env, users.reception, tenantId, {
          doctorId: doctorAId,
          branchId,
          serviceId,
          startsAt,
          phone: "+201005550001",
          patient: { kind: "existing", patientId: pExisting },
        });
      }
      await expect(
        createManualBooking(db, env, users.reception, tenantId, {
          doctorId: doctorAId,
          branchId,
          serviceId,
          startsAt: t.e4,
          phone: "+201005550001",
          patient: { kind: "existing", patientId: pExisting },
        }),
      ).rejects.toMatchObject({ status: 422 });
    });

    it("never displaces a confirmed slot (409 on the second booking)", async () => {
      await createManualBooking(db, env, users.reception, tenantId, {
        doctorId: doctorAId,
        branchId,
        serviceId,
        startsAt: t.displace,
        phone: "+201777000002",
        patient: newPatient("First Caller"),
      });
      await expect(
        createManualBooking(db, env, users.reception, tenantId, {
          doctorId: doctorAId,
          branchId,
          serviceId,
          startsAt: t.displace,
          phone: "+201777000003",
          patient: newPatient("Second Caller"),
        }),
      ).rejects.toMatchObject({ status: 409 });
    });
  });
});
