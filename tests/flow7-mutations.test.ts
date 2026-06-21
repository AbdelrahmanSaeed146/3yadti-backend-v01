import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { addPatientNote, getPatient, setPatientInstructions, updatePatientDetails } from "../src/patients/operator.js";
import { createDb } from "../src/db/client.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

describeWithDb("Flow 7 — patient mutations: edit / notes / instructions (S2)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const tenantId = randomUUID();
  const branchId = randomUUID();
  const doctorAId = randomUUID(); // owned by users.doctor
  const doctorBId = randomUUID();
  const serviceId = randomUUID();
  const users = { owner: randomUUID(), manager: randomUUID(), reception: randomUUID(), doctor: randomUUID() };
  const patients = { own: randomUUID(), peer: randomUUID() };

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
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `F7M ${role}`]);
    }
    await tx(async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1,$2,'F7 Mutations','pro')", [tenantId, `f7m-${tenantId.slice(0, 8)}`]);
      for (const role of ["owner", "manager", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,$3,'active')", [tenantId, users[role], role]);
      }
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1,$2,'Main','Cairo','1 St',true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1,$2,$3,'dr-a','Dr A','Dermatology')", [doctorAId, tenantId, users.doctor]);
      await c.query("insert into doctors (id, tenant_id, slug, display_name, specialty) values ($1,$2,'dr-b','Dr B','Dermatology')", [doctorBId, tenantId]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1,$2,'Consult',30,200)", [serviceId, tenantId]);
      await c.query("insert into patients (id, display_name) values ($1,'Sara Tpyo'),($2,'Mona Peer')", [patients.own, patients.peer]);
      await c.query("insert into patient_clinic_profiles (tenant_id, patient_id) values ($1,$2),($1,$3)", [tenantId, patients.own, patients.peer]);
      const appt = (doctorId: string, patientId: string) =>
        c.query(
          `insert into appointments (tenant_id, branch_id, doctor_id, service_id, patient_id, source, state, starts_at, ends_at, ticket_number, price_snapshot_egp)
           values ($1,$2,$3,$4,$5,'patient_online','Seen', now() - interval '3 days', now() - interval '3 days' + interval '30 minutes', 1, 200)`,
          [tenantId, branchId, doctorId, serviceId, patientId],
        );
      await appt(doctorAId, patients.own); // own patient is under doctorA
      await appt(doctorBId, patients.peer); // peer patient is under doctorB
    });
  });

  afterAll(async () => {
    await tx((c) => c.query("delete from tenants where id = $1", [tenantId]));
    await pool.query("delete from patients where id = any($1::uuid[])", [Object.values(patients)]);
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  /* --------------------------------- edit ---------------------------------- */

  describe("updatePatientDetails (Category A silent)", () => {
    it("owner fixes the name typo silently + writes a Category A audit row", async () => {
      await updatePatientDetails(db, users.owner, tenantId, patients.own, { name: "Sara Typo-Fixed" });
      const row = await tx((c) => c.query<{ display_name: string }>("select display_name from patients where id = $1", [patients.own]));
      expect(row.rows[0]!.display_name).toBe("Sara Typo-Fixed");
      const audit = await tx((c) =>
        c.query<{ metadata: Record<string, unknown> }>("select metadata from audit_logs where action = 'patient.edit' and target_id = $1", [patients.own]),
      );
      expect(audit.rowCount).toBe(1);
      expect(audit.rows[0]!.metadata).toMatchObject({ category: "A_silent" });
    });

    it("doctors cannot edit details (lack patient.edit) → 403", async () => {
      await expect(updatePatientDetails(db, users.doctor, tenantId, patients.own, { name: "Nope" })).rejects.toMatchObject({ status: 403 });
    });
  });

  /* --------------------------------- notes --------------------------------- */

  describe("addPatientNote (all staff; patient never sees)", () => {
    it("reception adds an internal note", async () => {
      const note = await addPatientNote(db, users.reception, tenantId, patients.own, "prefers mornings");
      expect(note.body).toBe("prefers mornings");
      expect(note.author_role).toBe("reception");
    });

    it("a doctor can note her OWN patient", async () => {
      const note = await addPatientNote(db, users.doctor, tenantId, patients.own, "always 15 min late");
      expect(note.author_role).toBe("doctor");
    });

    it("a doctor noting a PEER's patient → 404 (own-scope)", async () => {
      await expect(addPatientNote(db, users.doctor, tenantId, patients.peer, "x")).rejects.toMatchObject({ status: 404 });
    });

    it("empty note → 422", async () => {
      await expect(addPatientNote(db, users.owner, tenantId, patients.own, "   ")).rejects.toMatchObject({ status: 422 });
    });

    it("notes surface on the detail HUB (newest first), patient-invisible store", async () => {
      const d = await getPatient(db, users.owner, tenantId, patients.own);
      expect(d.notes?.length).toBeGreaterThanOrEqual(2);
    });
  });

  /* ----------------------------- instructions ------------------------------ */

  describe("setPatientInstructions (owner / own-doctor only)", () => {
    it("owner writes the patient-facing instructions", async () => {
      const r = await setPatientInstructions(db, users.owner, tenantId, patients.own, "Fast 8 hours before the test");
      expect(r.body).toBe("Fast 8 hours before the test");
      const d = await getPatient(db, users.owner, tenantId, patients.own);
      expect(d.instructions?.body).toBe("Fast 8 hours before the test");
    });

    it("a second write UPSERTS the single current instruction (no duplicate row)", async () => {
      await setPatientInstructions(db, users.doctor, tenantId, patients.own, "Bring previous results");
      const rows = await tx((c) => c.query<{ n: number }>("select count(*)::int n from patient_instructions where tenant_id = $1 and patient_id = $2", [tenantId, patients.own]));
      expect(Number(rows.rows[0]!.n)).toBe(1);
      const d = await getPatient(db, users.owner, tenantId, patients.own);
      expect(d.instructions?.body).toBe("Bring previous results");
    });

    it("reception cannot write instructions (not the pen) → 403", async () => {
      await expect(setPatientInstructions(db, users.reception, tenantId, patients.own, "x")).rejects.toMatchObject({ status: 403 });
    });

    it("manager cannot write instructions → 403", async () => {
      await expect(setPatientInstructions(db, users.manager, tenantId, patients.own, "x")).rejects.toMatchObject({ status: 403 });
    });

    it("a doctor writing a PEER's instructions → 404 (own-scope)", async () => {
      await expect(setPatientInstructions(db, users.doctor, tenantId, patients.peer, "x")).rejects.toMatchObject({ status: 404 });
    });
  });
});
