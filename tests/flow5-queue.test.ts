import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDb } from "../src/db/client.js";
import { callNext, getDoctorQueue, markNoShow, markSeen, reorderQueue, setNotArrived } from "../src/queue/service.js";
import { startSession } from "../src/sessions/service.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

describeWithDb("Flow 5 · S2 — live queue", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const tenantId = randomUUID();
  const branchId = randomUUID();
  const doctor1 = randomUUID(); // owned by doctorUser — the main queue
  const doctor2 = randomUUID(); // owned by otherDoctorUser — ownership negatives
  const serviceId = randomUUID();

  // p1..p4 ride doctor1's queue; p5 rides doctor2.
  const patients = {
    p1: randomUUID(),
    p2: randomUUID(),
    p3: randomUUID(),
    p4: randomUUID(),
    p5: randomUUID(),
  };

  const users = {
    owner: randomUUID(),
    manager: randomUUID(),
    reception: randomUUID(),
    doctorUser: randomUUID(),
    otherDoctorUser: randomUUID(),
    outsider: randomUUID(),
  };

  let session1 = ""; // doctor1's open session_doctor id
  let session2 = ""; // doctor2's open session_doctor id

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

  async function seedAppt(doctorId: string, patientId: string, hour: number, state: string, ticket: number) {
    const timeStr = `${String(hour).padStart(2, "0")}:00`;
    await withTenantTx((c) =>
      c.query(
        `insert into appointments (tenant_id, branch_id, doctor_id, service_id, patient_id, source, state, starts_at, ends_at, ticket_number)
         values ($1,$2,$3,$4,$5,'patient_online',$6,
           (((now() AT TIME ZONE 'Africa/Cairo')::date + $7::time) AT TIME ZONE 'Africa/Cairo'),
           (((now() AT TIME ZONE 'Africa/Cairo')::date + $7::time) AT TIME ZONE 'Africa/Cairo') + interval '30 minutes',
           $8)`,
        [tenantId, branchId, doctorId, serviceId, patientId, state, timeStr, ticket],
      ),
    );
  }

  function ticketOf<T extends { ticket: string }>(rows: T[], t: number): T | undefined {
    return rows.find((r) => r.ticket === String(t));
  }

  beforeAll(async () => {
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `S2 ${role}`]);
    }
    let i = 0;
    for (const [key, id] of Object.entries(patients)) {
      await pool.query("insert into patients (id, display_name) values ($1, $2)", [id, `QP ${key}`]);
      await pool.query("insert into patient_phones (patient_id, phone_e164, is_primary) values ($1,$2,true)", [id, `+2011555003${String(i).padStart(2, "0")}`]);
      i += 1;
    }

    await withTenantTx(async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key, timezone) values ($1, $2, $3, 'pro', 'Africa/Cairo')", [tenantId, `s2-${tenantId.slice(0, 8)}`, "S2 Clinic"]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,'owner','active')", [tenantId, users.owner]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,'manager','active')", [tenantId, users.manager]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,'reception','active')", [tenantId, users.reception]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,'doctor','active')", [tenantId, users.doctorUser]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1,$2,'doctor','active')", [tenantId, users.otherDoctorUser]);
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1,$2,'Main','Cairo','1 St',true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1,$2,$3,'dr-q1','Dr Q One','Dentistry')", [doctor1, tenantId, users.doctorUser]);
      await c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1,$2,$3,'dr-q2','Dr Q Two','Dentistry')", [doctor2, tenantId, users.otherDoctorUser]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1,$2,'Checkup',30,200)", [serviceId, tenantId]);
    });

    // doctor1: three arrived (CheckedIn) patients + one still-booked (Confirmed,
    // "due but not arrived") in time order.
    await seedAppt(doctor1, patients.p1, 9, "CheckedIn", 1);
    await seedAppt(doctor1, patients.p2, 10, "CheckedIn", 2);
    await seedAppt(doctor1, patients.p3, 11, "CheckedIn", 3);
    await seedAppt(doctor1, patients.p4, 12, "Confirmed", 4);
    // doctor2: one arrived patient (ownership negatives).
    await seedAppt(doctor2, patients.p5, 9, "CheckedIn", 5);
  });

  afterAll(async () => {
    await withTenantTx((c) => c.query("delete from tenants where id = $1", [tenantId]));
    await pool.query("delete from patients where id = any($1::uuid[])", [Object.values(patients)]);
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  describe("GET queue — preview before Start Clinic", () => {
    it("shows today's bookings as a read-only not-started preview", async () => {
      const queue = await getDoctorQueue(db, users.owner, tenantId, doctor1);
      expect(queue.status).toBe("not_started");
      expect(queue.sessionDoctorId).toBeNull();
      expect(queue.branchId).toBe(branchId);
      expect(queue.rows).toHaveLength(4);
      expect(queue.rows.every((r) => r.state === "waiting")).toBe(true);
      // CheckedIn → arrived → not_arrived false; Confirmed (p4) → not arrived.
      expect(ticketOf(queue.rows, 1)!.notArrived).toBe(false);
      expect(ticketOf(queue.rows, 4)!.notArrived).toBe(true);
    });
  });

  describe("start + projection", () => {
    it("starts both sessions and projects the checked-in patients into the queue", async () => {
      const s1 = await startSession(db, users.owner, tenantId, { doctorId: doctor1, branchId });
      session1 = s1.id;
      const s2 = await startSession(db, users.owner, tenantId, { doctorId: doctor2, branchId });
      session2 = s2.id;

      const queue = await getDoctorQueue(db, users.owner, tenantId, doctor1);
      expect(queue.status).toBe("in_session");
      expect(queue.sessionDoctorId).toBe(session1);
      expect(queue.rows).toHaveLength(4);
      // Position order follows appointment time (tickets 1..4).
      expect(queue.rows.map((r) => r.ticket)).toEqual(["1", "2", "3", "4"]);
      expect(queue.rows.every((r) => r.state === "waiting")).toBe(true);
    });
  });

  describe("RBAC + ownership (negatives never mutate)", () => {
    it("reception cannot call-next (lacks queue.call_next)", async () => {
      await expect(callNext(db, users.reception, tenantId, session1)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    });
    it("reception cannot mark-seen (lacks queue.mark_seen)", async () => {
      const queue = await getDoctorQueue(db, users.owner, tenantId, doctor1);
      const entryId = queue.rows[0]!.id;
      await expect(markSeen(db, users.reception, tenantId, entryId)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    });
    it("a non-member gets 404 (no cross-tenant leak)", async () => {
      await expect(callNext(db, users.outsider, tenantId, session1)).rejects.toMatchObject({ status: 404, code: "not_found" });
    });
    it("a doctor cannot act on another doctor's queue (ownership 403)", async () => {
      await expect(callNext(db, users.otherDoctorUser, tenantId, session1)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    });
    it("a doctor cannot reorder (lacks queue.manage)", async () => {
      const queue = await getDoctorQueue(db, users.otherDoctorUser, tenantId, doctor2);
      const entryId = queue.rows[0]!.id;
      await expect(reorderQueue(db, users.otherDoctorUser, tenantId, session2, { entryId, direction: "earlier" })).rejects.toMatchObject({ status: 403, code: "forbidden" });
    });
  });

  describe("reorder (reception) + not-arrived", () => {
    it("reception swaps two positions then reverts", async () => {
      const before = await getDoctorQueue(db, users.reception, tenantId, doctor1);
      const p4 = ticketOf(before.rows, 4)!;
      const moved = await reorderQueue(db, users.reception, tenantId, session1, { entryId: p4.id, direction: "earlier" });
      expect(moved.rows.map((r) => r.ticket)).toEqual(["1", "2", "4", "3"]);
      const reverted = await reorderQueue(db, users.reception, tenantId, session1, { entryId: p4.id, direction: "later" });
      expect(reverted.rows.map((r) => r.ticket)).toEqual(["1", "2", "3", "4"]);
    });

    it("reception toggles the not-arrived flag (place kept either way)", async () => {
      const before = await getDoctorQueue(db, users.reception, tenantId, doctor1);
      const p4 = ticketOf(before.rows, 4)!;
      expect(p4.notArrived).toBe(true); // Confirmed booking defaults to not-arrived

      const cleared = await setNotArrived(db, users.reception, tenantId, p4.id, false);
      expect(ticketOf(cleared.rows, 4)!.notArrived).toBe(false);

      const reset = await setNotArrived(db, users.reception, tenantId, p4.id, true);
      expect(ticketOf(reset.rows, 4)!.notArrived).toBe(true);
      expect(reset.rows.map((r) => r.ticket)).toEqual(["1", "2", "3", "4"]); // place kept
    });
  });

  describe("call-next / mark-seen (the consultation singleton)", () => {
    it("a doctor calls the first arrived patient into the room (own queue)", async () => {
      const queue = await callNext(db, users.doctorUser, tenantId, session1);
      expect(ticketOf(queue.rows, 1)!.state).toBe("in_consultation");
      expect(ticketOf(queue.rows, 2)!.state).toBe("waiting");

      const inConsult = await withTenantTx((c) =>
        c.query<{ count: string }>("select count(*)::int as count from appointments where doctor_id = $1 and state = 'InConsultation'", [doctor1]),
      );
      expect(Number(inConsult.rows[0]?.count)).toBe(1);
    });

    it("a second call-next with the room busy NOTIFIES the next patient (never a second consult)", async () => {
      const queue = await callNext(db, users.owner, tenantId, session1);
      expect(ticketOf(queue.rows, 1)!.state).toBe("in_consultation");
      expect(ticketOf(queue.rows, 2)!.state).toBe("called");

      const inConsult = await withTenantTx((c) =>
        c.query<{ count: string }>("select count(*)::int as count from appointments where doctor_id = $1 and state = 'InConsultation'", [doctor1]),
      );
      expect(Number(inConsult.rows[0]?.count)).toBe(1); // singleton holds
    });

    it("marking the consult Seen auto-promotes the called patient into the room", async () => {
      const before = await getDoctorQueue(db, users.doctorUser, tenantId, doctor1);
      const p1 = ticketOf(before.rows, 1)!;
      const queue = await markSeen(db, users.doctorUser, tenantId, p1.id);
      expect(ticketOf(queue.rows, 1)!.state).toBe("seen");
      expect(ticketOf(queue.rows, 2)!.state).toBe("in_consultation");

      const seen = await withTenantTx((c) =>
        c.query<{ count: string }>("select count(*)::int as count from appointments where doctor_id = $1 and state = 'Seen'", [doctor1]),
      );
      expect(Number(seen.rows[0]?.count)).toBe(1);
    });

    it("call-next skips a not-arrived patient", async () => {
      // Room busy with p2; next arrived is p3 (p4 is flagged not-arrived → skipped).
      const queue = await callNext(db, users.owner, tenantId, session1);
      expect(ticketOf(queue.rows, 3)!.state).toBe("called");
      expect(ticketOf(queue.rows, 4)!.state).toBe("waiting"); // not-arrived, never called
      expect(ticketOf(queue.rows, 4)!.notArrived).toBe(true);
    });
  });

  describe("mark-no-show (free, no message)", () => {
    it("reception marks the not-arrived patient no-show", async () => {
      const before = await getDoctorQueue(db, users.reception, tenantId, doctor1);
      const p4 = ticketOf(before.rows, 4)!;
      const queue = await markNoShow(db, users.reception, tenantId, p4.id);
      expect(ticketOf(queue.rows, 4)!.state).toBe("no_show");

      const noShow = await withTenantTx((c) =>
        c.query<{ count: string }>("select count(*)::int as count from appointments where doctor_id = $1 and state = 'NoShow'", [doctor1]),
      );
      expect(Number(noShow.rows[0]?.count)).toBe(1);

      // No-show fires NO patient message (it is free).
      const messages = await withTenantTx((c) =>
        c.query<{ count: string }>("select count(*)::int as count from notification_messages where tenant_id = $1 and patient_id = $2", [tenantId, patients.p4]),
      );
      expect(Number(messages.rows[0]?.count)).toBe(0);
    });
  });

  describe("queue_events audit stream", () => {
    it("records the operator actions for the session", async () => {
      const events = await withTenantTx((c) =>
        c.query<{ event_type: string; count: string }>(
          "select event_type, count(*)::int as count from queue_events where session_doctor_id = $1 group by event_type",
          [session1],
        ),
      );
      const byType = Object.fromEntries(events.rows.map((r) => [r.event_type, Number(r.count)]));
      expect(byType.call_next).toBeGreaterThanOrEqual(3); // 2 seats + 1 notify + 1 auto-promote
      expect(byType.mark_seen).toBeGreaterThanOrEqual(1);
      expect(byType.mark_no_show).toBeGreaterThanOrEqual(1);
      expect(byType.reorder).toBeGreaterThanOrEqual(2);
      expect(byType.not_arrived).toBeGreaterThanOrEqual(1);
    });
  });
});
