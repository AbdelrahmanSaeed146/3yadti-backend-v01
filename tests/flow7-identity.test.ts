import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadEnv, type Env } from "../src/config/env.js";
import { createDb } from "../src/db/client.js";
import { getPatient } from "../src/patients/operator.js";
import {
  confirmPatientErasure,
  confirmPatientPhoneChange,
  requestPatientErasureOtp,
  requestPatientPhoneChangeOtp,
} from "../src/patients/operator-identity.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

describeWithDb("Flow 7 — operator phone change + erasure (S3)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });
  let env: Env;

  const tenantId = randomUUID();
  const branchId = randomUUID();
  const doctorId = randomUUID();
  const serviceId = randomUUID();
  const users = { owner: randomUUID(), reception: randomUUID(), doctor: randomUUID() };
  const phoneUser = randomUUID(); // a real user account behind pPhone
  const patients = { phone: randomUUID(), erase: randomUUID(), future: randomUUID(), taken: randomUUID() };

  const P = { phone: "+201550000001", erase: "+201550000002", future: "+201550000003", taken: "+201550000009", fresh: "+201550000010" };

  async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      const out = await fn(c);
      await c.query("commit");
      return out;
    } catch (e) {
      await c.query("rollback");
      throw e;
    } finally {
      c.release();
    }
  }

  beforeAll(async () => {
    env = loadEnv();
    for (const [r, id] of Object.entries(users)) await pool.query("insert into users (id, display_name) values ($1,$2)", [id, `F7I ${r}`]);
    await pool.query("insert into users (id, display_name) values ($1,'F7I phoneUser')", [phoneUser]);
    await pool.query("insert into user_phones (user_id, phone_e164, is_primary, verified_at) values ($1,$2,true,now())", [phoneUser, P.phone]);

    await tx(async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1,$2,'F7 Identity','pro')", [tenantId, `f7i-${tenantId.slice(0, 8)}`]);
      for (const role of ["owner", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,$3,'active')", [tenantId, users[role], role]);
      }
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1,$2,'Main','Cairo','1 St',true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1,$2,$3,'dr-i','Dr I','Dermatology')", [doctorId, tenantId, users.doctor]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1,$2,'Consult',30,200)", [serviceId, tenantId]);

      // pPhone has a real user account; pErase has none (no primary_user_id).
      await c.query("insert into patients (id, display_name, primary_user_id) values ($1,'Phone Pat',$2)", [patients.phone, phoneUser]);
      await c.query("insert into patients (id, display_name) values ($1,'Erase Pat'),($2,'Future Pat'),($3,'Taken Pat')", [patients.erase, patients.future, patients.taken]);
      const pp = (pid: string, ph: string) => c.query("insert into patient_phones (patient_id, phone_e164, is_primary, verified_at) values ($1,$2,true,now())", [pid, ph]);
      await pp(patients.phone, P.phone);
      await pp(patients.erase, P.erase);
      await pp(patients.future, P.future);
      await pp(patients.taken, P.taken);
      for (const pid of Object.values(patients)) await c.query("insert into patient_clinic_profiles (tenant_id, patient_id) values ($1,$2)", [tenantId, pid]);

      // pFuture has a confirmed appointment in the future (blocks erasure).
      await c.query(
        `insert into appointments (tenant_id, branch_id, doctor_id, service_id, patient_id, source, state, starts_at, ends_at, ticket_number, price_snapshot_egp)
         values ($1,$2,$3,$4,$5,'patient_online','Confirmed', now() + interval '3 days', now() + interval '3 days' + interval '30 minutes', 1, 200)`,
        [tenantId, branchId, doctorId, serviceId, patients.future],
      );
    });
  });

  afterAll(async () => {
    await tx((c) => c.query("delete from tenants where id = $1", [tenantId]));
    await pool.query("delete from patients where id = any($1::uuid[])", [Object.values(patients)]);
    await pool.query("delete from users where id = any($1::uuid[])", [[...Object.values(users), phoneUser]]);
    await pool.end();
  });

  /* ----------------------------- phone change ------------------------------ */

  describe("phone change (OTP to the NEW number)", () => {
    it("owner changes the phone after OTP — patient_phones AND the linked user_phones move", async () => {
      const req = await requestPatientPhoneChangeOtp(db, env, users.owner, tenantId, patients.phone, P.fresh);
      expect(req.challenge_id).toBeTruthy();
      const res = await confirmPatientPhoneChange(db, env, users.owner, tenantId, patients.phone, req.challenge_id, env.OTP_DEV_CODE);
      expect(res.new_phone).toBe(P.fresh);

      const pp = await tx((c) => c.query<{ phone_e164: string; verified_at: string | null }>("select phone_e164, verified_at from patient_phones where patient_id = $1 and is_primary = true", [patients.phone]));
      expect(pp.rows[0]!.phone_e164).toBe(P.fresh);
      expect(pp.rows[0]!.verified_at).not.toBeNull();
      const up = await tx((c) => c.query<{ phone_e164: string }>("select phone_e164 from user_phones where user_id = $1 and is_primary = true", [phoneUser]));
      expect(up.rows[0]!.phone_e164).toBe(P.fresh); // linked account kept in step
    });

    it("a number already owned by another patient is blocked → 409 (contact support)", async () => {
      await expect(requestPatientPhoneChangeOtp(db, env, users.owner, tenantId, patients.erase, P.taken)).rejects.toMatchObject({ status: 409 });
    });

    it("changing to the same number → 422", async () => {
      await expect(requestPatientPhoneChangeOtp(db, env, users.owner, tenantId, patients.erase, P.erase)).rejects.toMatchObject({ status: 422 });
    });

    it("doctors cannot change a phone (lack patient.change_phone) → 403", async () => {
      await expect(requestPatientPhoneChangeOtp(db, env, users.doctor, tenantId, patients.erase, P.fresh)).rejects.toMatchObject({ status: 403 });
    });
  });

  /* -------------------------------- erasure -------------------------------- */

  describe("erasure assist (patient confirms by OTP; per-clinic anonymize-in-place)", () => {
    it("a future booking blocks erasure BEFORE the OTP → 409 (Category C)", async () => {
      await expect(requestPatientErasureOtp(db, env, users.owner, tenantId, patients.future)).rejects.toMatchObject({ status: 409 });
    });

    it("doctors cannot erase (lack patient.erase) → 403", async () => {
      await expect(requestPatientErasureOtp(db, env, users.doctor, tenantId, patients.erase)).rejects.toMatchObject({ status: 403 });
    });

    it("a wrong OTP code → 401 and the patient is NOT erased", async () => {
      const req = await requestPatientErasureOtp(db, env, users.owner, tenantId, patients.erase);
      await expect(confirmPatientErasure(db, env, users.owner, tenantId, patients.erase, req.challenge_id, "000000")).rejects.toMatchObject({ status: 401 });
      const prof = await tx((c) => c.query<{ erased_at: string | null }>("select erased_at from patient_clinic_profiles where tenant_id = $1 and patient_id = $2", [tenantId, patients.erase]));
      expect(prof.rows[0]!.erased_at).toBeNull();
    });

    it("owner erases after the patient confirms — anonymise-in-place + erasure-request row + audit", async () => {
      const req = await requestPatientErasureOtp(db, env, users.owner, tenantId, patients.erase);
      const res = await confirmPatientErasure(db, env, users.owner, tenantId, patients.erase, req.challenge_id, env.OTP_DEV_CODE);
      expect(res.erased).toBe(true);
      expect(res.clinics_erased).toBe(1);

      const prof = await tx((c) =>
        c.query<{ erased_at: string | null; reminders_enabled: boolean; marketing_opt_in: boolean }>(
          "select erased_at, reminders_enabled, marketing_opt_in from patient_clinic_profiles where tenant_id = $1 and patient_id = $2",
          [tenantId, patients.erase],
        ),
      );
      expect(prof.rows[0]!.erased_at).not.toBeNull();
      expect(prof.rows[0]!.reminders_enabled).toBe(false);
      expect(prof.rows[0]!.marketing_opt_in).toBe(false);

      const erq = await tx((c) => c.query<{ n: number }>("select count(*)::int n from patient_erasure_requests where tenant_id = $1 and scope = 'clinic'", [tenantId]));
      expect(Number(erq.rows[0]!.n)).toBeGreaterThanOrEqual(1);
      const audit = await tx((c) => c.query<{ n: number }>("select count(*)::int n from audit_logs where action = 'patient.erase' and target_id = $1", [patients.erase]));
      expect(Number(audit.rows[0]!.n)).toBe(1);

      // The roster/detail now reads as an anonymous shell.
      const d = await getPatient(db, users.owner, tenantId, patients.erase);
      expect(d.flags).toContain("anonymized");
      expect(d.display_name).toBe("Erased patient");
    });
  });
});
