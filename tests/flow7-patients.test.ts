import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getPatient, listPatients } from "../src/patients/operator.js";
import { createDb } from "../src/db/client.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

describeWithDb("Flow 7 — operator patient roster + detail (S1)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  const branchId = randomUUID();
  const doctorAId = randomUUID(); // owned by users.doctor
  const doctorBId = randomUUID();
  const serviceId = randomUUID();

  const users = { owner: randomUUID(), manager: randomUUID(), reception: randomUUID(), doctor: randomUUID() };

  const patients = {
    seen: randomUUID(), // doctorA · 2 Seen visits + 1 future Confirmed + a dependent · reminders off · opt-in
    noshow: randomUUID(), // doctorA · 1 NoShow · unverified phone
    other: randomUUID(), // doctorB only — the doctor must NOT see this one
    anon: randomUUID(), // erased clinic profile → anonymous shell
    profileOnly: randomUUID(), // clinic profile, no appointments (owner sees, doctor doesn't)
    dep: randomUUID(), // dependent of `seen`'s guardian
  };
  const guardian = randomUUID(); // primary_user_id for `seen` + guardian of `dep`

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

  beforeAll(async () => {
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `F7 ${role}`]);
    }
    await pool.query("insert into users (id, display_name) values ($1, 'F7 guardian')", [guardian]);

    await withTenantTx(otherTenantId, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, 'F7 Other', 'pro')", [otherTenantId, `f7s1o-${otherTenantId.slice(0, 8)}`]);
    });

    await withTenantTx(tenantId, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, 'F7 Patients', 'pro')", [tenantId, `f7s1-${tenantId.slice(0, 8)}`]);
      for (const role of ["owner", "manager", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1, $2, 'Main', 'Cairo', '1 St', true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1, $2, $3, 'dr-a', 'Dr Alpha', 'Dermatology')", [doctorAId, tenantId, users.doctor]);
      await c.query("insert into doctors (id, tenant_id, slug, display_name, specialty) values ($1, $2, 'dr-b', 'Dr Beta', 'Dermatology')", [doctorBId, tenantId]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1, $2, 'Consult', 30, 200)", [serviceId, tenantId]);

      // patients (global)
      await c.query("insert into patients (id, display_name, primary_user_id, date_of_birth, gender) values ($1, 'Sara Ali', $2, '1990-05-01', 'female')", [patients.seen, guardian]);
      await c.query("insert into patients (id, display_name) values ($1, 'Omar Nabil')", [patients.noshow]);
      await c.query("insert into patients (id, display_name) values ($1, 'Mona Adel')", [patients.other]);
      await c.query("insert into patients (id, display_name, is_anonymized) values ($1, 'WAS Layla', false)", [patients.anon]);
      await c.query("insert into patients (id, display_name) values ($1, 'Hana Profile')", [patients.profileOnly]);
      await c.query("insert into patients (id, display_name) values ($1, 'Tala Kid')", [patients.dep]);
      await c.query("insert into dependents (guardian_user_id, patient_id, relationship) values ($1, $2, 'child')", [guardian, patients.dep]);

      // phones (verified except noshow → unverified flag)
      await c.query("insert into patient_phones (patient_id, phone_e164, is_primary, verified_at) values ($1, '+201001112233', true, now())", [patients.seen]);
      await c.query("insert into patient_phones (patient_id, phone_e164, is_primary, verified_at) values ($1, '+201004445566', true, null)", [patients.noshow]);
      await c.query("insert into patient_phones (patient_id, phone_e164, is_primary, verified_at) values ($1, '+201007778899', true, now())", [patients.other]);

      // clinic profiles (the roster boundary). seen: opt-in + reminders OFF. anon: erased.
      const prof = (pid: string, opts: { marketing?: boolean; reminders?: boolean; erased?: boolean } = {}) =>
        c.query(
          "insert into patient_clinic_profiles (tenant_id, patient_id, marketing_opt_in, reminders_enabled, erased_at) values ($1, $2, $3, $4, $5)",
          [tenantId, pid, opts.marketing ?? false, opts.reminders ?? true, opts.erased ? new Date() : null],
        );
      await prof(patients.seen, { marketing: true, reminders: false });
      await prof(patients.noshow, {});
      await prof(patients.other, {});
      await prof(patients.anon, { erased: true });
      await prof(patients.profileOnly, {});

      const ins = (doctorId: string, patientId: string, startsExpr: string, state: string, ticket: number) =>
        c.query(
          `insert into appointments (tenant_id, branch_id, doctor_id, service_id, patient_id, source, state, starts_at, ends_at, ticket_number, price_snapshot_egp)
           values ($1,$2,$3,$4,$5,'patient_online',$6, ${startsExpr}, ${startsExpr} + interval '30 minutes', ${ticket}, 200)`,
          [tenantId, branchId, doctorId, serviceId, patientId, state],
        );
      // seen: 2 completed visits + 1 future confirmed (upcoming)
      await ins(doctorAId, patients.seen, "now() - interval '20 days'", "Seen", 1);
      await ins(doctorAId, patients.seen, "now() - interval '5 days'", "Seen", 2);
      await ins(doctorAId, patients.seen, "now() + interval '5 days'", "Confirmed", 3);
      // noshow on doctorA
      await ins(doctorAId, patients.noshow, "now() - interval '3 days'", "NoShow", 1);
      // other patient only on doctorB
      await ins(doctorBId, patients.other, "now() - interval '2 days'", "Seen", 1);
    });
  });

  afterAll(async () => {
    await withTenantTx(tenantId, (c) => c.query("delete from tenants where id = $1", [tenantId]));
    await withTenantTx(otherTenantId, (c) => c.query("delete from tenants where id = $1", [otherTenantId]));
    await pool.query("delete from patients where id = any($1::uuid[])", [Object.values(patients)]);
    await pool.query("delete from users where id = any($1::uuid[])", [[...Object.values(users), guardian]]);
    await pool.end();
  });

  /* --------------------------------- roster -------------------------------- */

  describe("listPatients", () => {
    it("owner sees every clinic patient with phone + visit counts + flags", async () => {
      const { patients: rows } = await listPatients(db, users.owner, tenantId);
      const byId = new Map(rows.map((r) => [r.id, r]));
      expect(byId.size).toBeGreaterThanOrEqual(5);

      const seen = byId.get(patients.seen)!;
      expect(seen.phone).toBe("+201001112233");
      expect(seen.visits).toBe(2);
      expect(seen.no_shows).toBe(0);
      expect(seen.last_visit).not.toBeNull();
      expect(seen.flags).toContain("optin");
      expect(seen.flags).toContain("reminders_off");

      expect(byId.get(patients.noshow)!.flags).toContain("unverified");
      expect(byId.get(patients.noshow)!.no_shows).toBe(1);
    });

    it("anonymous shell hides name + phone and carries the anonymized flag", async () => {
      const { patients: rows } = await listPatients(db, users.owner, tenantId);
      const anon = rows.find((r) => r.id === patients.anon)!;
      expect(anon.display_name).toBe("Erased patient");
      expect(anon.phone).toBeNull();
      expect(anon.flags).toContain("anonymized");
    });

    it("scopes a doctor to her OWN patients only (excludes a peer's patient)", async () => {
      const { patients: rows } = await listPatients(db, users.doctor, tenantId);
      const ids = rows.map((r) => r.id);
      expect(ids).toContain(patients.seen); // appt under doctorA
      expect(ids).not.toContain(patients.other); // doctorB only
      expect(ids).not.toContain(patients.profileOnly); // no appt under her
    });

    it("searches by name and by phone digits", async () => {
      const byName = await listPatients(db, users.owner, tenantId, "Sara");
      expect(byName.patients.map((r) => r.id)).toContain(patients.seen);

      const byPhone = await listPatients(db, users.owner, tenantId, "4445566");
      expect(byPhone.patients.map((r) => r.id)).toContain(patients.noshow);
    });
  });

  /* --------------------------------- detail -------------------------------- */

  describe("getPatient", () => {
    it("returns the HUB: history with price snapshot, upcoming, dependents, empty notes, no instructions", async () => {
      const d = await getPatient(db, users.owner, tenantId, patients.seen);
      expect(d.display_name).toBe("Sara Ali");
      expect(d.visits).toBe(2);
      expect(d.history.length).toBe(3);
      expect(d.history.every((h) => h.price_snapshot_egp === 200)).toBe(true);
      expect(d.upcoming).not.toBeNull();
      expect(d.dependents.map((x) => x.id)).toContain(patients.dep);
      expect(d.notes).toEqual([]); // notes.view granted → empty list, not null
      expect(d.instructions).toBeNull();
      expect(d.can.edit).toBe(true);
      expect(d.can.instructions_write).toBe(true);
    });

    it("reception can read but cannot write the patient-facing instructions pen", async () => {
      const d = await getPatient(db, users.reception, tenantId, patients.seen);
      expect(d.can.edit).toBe(true);
      expect(d.can.erase).toBe(true);
      expect(d.can.instructions_write).toBe(false); // owner / own-doctor only
    });

    it("404s when a doctor opens a patient that is not hers", async () => {
      await expect(getPatient(db, users.doctor, tenantId, patients.other)).rejects.toMatchObject({ status: 404 });
    });

    it("doctor CAN open her own patient", async () => {
      const d = await getPatient(db, users.doctor, tenantId, patients.seen);
      expect(d.id).toBe(patients.seen);
      // doctor's history is scoped to her own appointments with this patient
      expect(d.history.every((h) => h.doctor_name === "Dr Alpha")).toBe(true);
    });

    it("404s for an unknown patient id (never confirms existence)", async () => {
      await expect(getPatient(db, users.owner, tenantId, randomUUID())).rejects.toMatchObject({ status: 404 });
    });
  });
});
