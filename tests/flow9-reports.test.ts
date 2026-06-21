import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getReports, getReportsForExport, reportsCsv, reportsResponse } from "../src/reports/service.js";
import { createDb } from "../src/db/client.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

/**
 * Flow 9 · S4 — clinic reports (MNY-02). The seven reports, a date-range +
 * per-doctor filter, on screen + CSV. Pro+ tier gate; reports.view (owner +
 * manager) reads, reports.export exports, reception/doctors never see reports.
 * Income is an honest ESTIMATE (Σ price snapshots of Seen visits).
 *
 * The fixture lands a deterministic month (March 2025, Africa/Cairo) so every
 * count is asserted exactly, then queried with an explicit window.
 */
describeWithDb("Flow 9 — clinic reports (S4)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });

  const tenantId = randomUUID(); // Pro — the data-rich fixture
  const starterId = randomUUID(); // Starter — the Pro+ gate
  const branchId = randomUUID();
  const doctorAId = randomUUID(); // owned by the doctor user
  const doctorBId = randomUUID();
  const serviceId = randomUUID();
  const sessionId = randomUUID();
  const sessionDoctorAId = randomUUID();

  const users = { owner: randomUUID(), manager: randomUUID(), reception: randomUUID(), doctor: randomUUID() };
  const p = { p1: randomUUID(), p2: randomUUID(), p3: randomUUID(), p4: randomUUID() };
  const a = {
    a1: randomUUID(), a2: randomUUID(), a3: randomUUID(), a4: randomUUID(), a5: randomUUID(), a6: randomUUID(),
    b1: randomUUID(), b2: randomUUID(),
  };

  const FROM = "2025-03-01";
  const TO = "2025-03-31";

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

  // A clinic-local wall-clock timestamp → timestamptz.
  const ts = (local: string) => `'${local}'::timestamp at time zone 'Africa/Cairo'`;

  beforeAll(async () => {
    for (const [role, id] of Object.entries(users)) {
      await pool.query("insert into users (id, display_name) values ($1, $2)", [id, `F9R ${role}`]);
    }

    // The Starter clinic — gate only (no data needed).
    await withTenantTx(starterId, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, 'F9R Starter', 'starter')", [starterId, `f9r-st-${starterId.slice(0, 8)}`]);
      await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, 'owner', 'active')", [starterId, users.owner]);
    });

    await withTenantTx(tenantId, async (c) => {
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, 'F9R Reports', 'pro')", [tenantId, `f9r-${tenantId.slice(0, 8)}`]);
      for (const role of ["owner", "manager", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1, $2, 'Main', 'Cairo', '1 St', true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1, $2, $3, 'dr-a', 'Dr A', 'Dermatology')", [doctorAId, tenantId, users.doctor]);
      await c.query("insert into doctors (id, tenant_id, slug, display_name, specialty) values ($1, $2, 'dr-b', 'Dr B', 'Dermatology')", [doctorBId, tenantId]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1, $2, 'Consult', 30, 200)", [serviceId, tenantId]);

      await c.query("insert into patients (id, display_name) values ($1,'P One'),($2,'P Two'),($3,'P Three'),($4,'P Four')", [p.p1, p.p2, p.p3, p.p4]);
      // first_seen splits new (within window) vs returning (before window); opt-ins = p1, p4.
      const pcp = (patientId: string, firstSeen: string, optIn: boolean) =>
        c.query("insert into patient_clinic_profiles (tenant_id, patient_id, first_seen_at, marketing_opt_in) values ($1,$2,$3,$4)", [tenantId, patientId, firstSeen, optIn]);
      await pcp(p.p1, "2025-03-05T00:00:00Z", true);
      await pcp(p.p2, "2025-03-08T00:00:00Z", false);
      await pcp(p.p3, "2025-01-01T00:00:00Z", false);
      await pcp(p.p4, "2025-02-01T00:00:00Z", true);

      // appointments — distinct per-doctor times (no EXCLUDE collisions).
      let ticket = 100;
      const ins = (id: string, doctorId: string, patientId: string, local: string, state: string, source: string, price = 200) =>
        c.query(
          `insert into appointments (id, tenant_id, branch_id, doctor_id, service_id, patient_id, source, state, starts_at, ends_at, ticket_number, price_snapshot_egp)
           values ($1,$2,$3,$4,$5,$6,$7,$8, ${ts(local)}, ${ts(local)} + interval '30 minutes', $9, $10)`,
          [id, tenantId, branchId, doctorId, serviceId, patientId, source, state, ++ticket, price],
        );
      // Doctor A
      await ins(a.a1, doctorAId, p.p1, "2025-03-10 10:00", "Seen", "patient_online");
      await ins(a.a2, doctorAId, p.p2, "2025-03-10 11:00", "Seen", "operator_manual");
      await ins(a.a3, doctorAId, p.p3, "2025-03-11 10:00", "NoShow", "walk_in");
      await ins(a.a4, doctorAId, p.p3, "2025-03-12 10:00", "NoShow", "patient_online"); // p3 → repeat no-show
      await ins(a.a5, doctorAId, p.p1, "2025-03-15 10:00", "Confirmed", "patient_online"); // upcoming
      await ins(a.a6, doctorAId, p.p2, "2025-03-13 10:00", "CancelledByPatient", "patient_online");
      // Doctor B
      await ins(a.b1, doctorBId, p.p4, "2025-03-10 10:00", "Seen", "patient_online");
      await ins(a.b2, doctorBId, p.p4, "2025-03-14 10:00", "CancelledByClinic", "patient_online");

      // Reviews — R1/R2 on doctor A, R3 on doctor B.
      const rv = (doctorId: string, dr: number, cr: number, local: string) =>
        c.query(
          `insert into reviews (tenant_id, doctor_id, doctor_rating, clinic_rating, body, status, created_at)
           values ($1,$2,$3,$4,'ok','published', ${ts(local)})`,
          [tenantId, doctorId, dr, cr],
        );
      await rv(doctorAId, 5, 4, "2025-03-10 12:00");
      await rv(doctorAId, 3, 5, "2025-03-11 12:00");
      await rv(doctorBId, 4, 4, "2025-03-12 12:00");

      // Credit usage — clinic-wide notification ledger, grouped by the real
      // message categories (OTP weight 0; service/patient_touch utility weight 1).
      // 'marketing' (weight 15) has no category yet — Wave 1; the report surfaces
      // whatever categories actually exist.
      const msg = (category: string, weight: number, cost: number, local: string) =>
        c.query(
          `insert into notification_messages (tenant_id, recipient_phone, thread, template_key, category, status, credit_weight, credit_cost, created_at)
           values ($1,'+201000000000','t','tpl',$2,'sent',$3,$4, ${ts(local)})`,
          [tenantId, category, weight, cost],
        );
      await msg("otp", 0, 0, "2025-03-10 09:00");
      await msg("patient_touch", 1, 1, "2025-03-10 10:00");
      await msg("patient_touch", 1, 1, "2025-03-11 10:00");
      await msg("service", 1, 1, "2025-03-12 10:00");

      // Day operations — a session + queue for doctor A (two completed consults + one delay broadcast).
      await c.query("insert into clinic_sessions (id, tenant_id, branch_id, business_date, status) values ($1,$2,$3,'2025-03-10','closed')", [sessionId, tenantId, branchId]);
      await c.query("insert into session_doctors (id, tenant_id, session_id, doctor_id, status) values ($1,$2,$3,$4,'closed')", [sessionDoctorAId, tenantId, sessionId, doctorAId]);
      const qe = (appointmentId: string, position: number, checkedIn: string, called: string, started: string, completed: string) =>
        c.query(
          `insert into queue_entries (tenant_id, session_doctor_id, appointment_id, lane, position, checked_in_at, called_at, consultation_started_at, completed_at)
           values ($1,$2,$3,'done',$4, ${ts(checkedIn)}, ${ts(called)}, ${ts(started)}, ${ts(completed)})`,
          [tenantId, sessionDoctorAId, appointmentId, position],
        );
      await qe(a.a1, 1, "2025-03-10 09:50", "2025-03-10 10:00", "2025-03-10 10:00", "2025-03-10 10:20"); // wait 10, consult 20
      await qe(a.a2, 2, "2025-03-10 10:50", "2025-03-10 11:00", "2025-03-10 11:00", "2025-03-10 11:30"); // wait 10, consult 30
      await c.query(
        `insert into queue_events (tenant_id, session_doctor_id, event_type, created_at) values ($1,$2,'delay_broadcast', ${ts("2025-03-10 10:05")})`,
        [tenantId, sessionDoctorAId],
      );
    });
  });

  afterAll(async () => {
    for (const tid of [tenantId, starterId]) {
      await withTenantTx(tid, (c) => c.query("delete from tenants where id = $1", [tid]));
    }
    await pool.query("delete from patients where id = any($1::uuid[])", [Object.values(p)]);
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  it("the seven reports — exact counts across all doctors (reports.view: owner)", async () => {
    const r = await getReports(db, users.owner, tenantId, { from: FROM, to: TO });

    expect(r.range).toEqual({ from: FROM, to: TO });
    expect(r.doctors.map((d) => d.name).sort()).toEqual(["Dr A", "Dr B"]);

    // 1 · bookings
    expect(r.bookings.total).toBe(8);
    expect(r.bookings.bySource).toEqual({ online: 6, phone: 1, walkin: 1 });
    expect(r.bookings.byOutcome).toEqual({ seen: 3, noShow: 2, cancelled: 2, upcoming: 1 });
    // 2 · no-shows & cancellations
    expect(r.noShows).toEqual({ noShows: 2, cancellations: 2, repeatNoShowPatients: 1 });
    // 3 · patients
    expect(r.patients).toEqual({ active: 4, newPatients: 2, returning: 2, optIns: 2 });
    // 4 · estimated income (Σ price snapshots of Seen visits)
    expect(r.income).toEqual({ estimatedEgp: 600, completedVisits: 3 });
    // 5 · credit usage by message type
    expect(r.credits.used).toBe(3);
    expect(r.credits.byCategory).toEqual(
      expect.arrayContaining([
        { category: "patient_touch", weight: 1, count: 2, credits: 2 },
        { category: "service", weight: 1, count: 1, credits: 1 },
        { category: "otp", weight: 0, count: 1, credits: 0 },
      ]),
    );
    // 6 · reviews trend
    expect(r.reviews.count).toBe(3);
    expect(r.reviews.avgDoctor).toBe(4); // (5+3+4)/3
    expect(r.reviews.avgClinic).toBe(4.3); // (4+5+4)/3 → 4.333 → 4.3
    // 7 · day operations
    expect(r.operations.avgWaitMinutes).toBe(10);
    expect(r.operations.avgConsultationMinutes).toBe(25);
    expect(r.operations.delayBroadcasts).toBe(1);
    expect(r.operations.completedConsultations).toBe(2);
  });

  it("the per-doctor filter slices every report; credit usage stays clinic-wide", async () => {
    const r = await getReports(db, users.owner, tenantId, { from: FROM, to: TO, doctorId: doctorAId });

    expect(r.doctorId).toBe(doctorAId);
    expect(r.bookings.total).toBe(6);
    expect(r.bookings.bySource).toEqual({ online: 4, phone: 1, walkin: 1 });
    expect(r.bookings.byOutcome).toEqual({ seen: 2, noShow: 2, cancelled: 1, upcoming: 1 });
    expect(r.noShows).toEqual({ noShows: 2, cancellations: 1, repeatNoShowPatients: 1 });
    expect(r.patients).toEqual({ active: 3, newPatients: 2, returning: 1, optIns: 1 });
    expect(r.income).toEqual({ estimatedEgp: 400, completedVisits: 2 });
    expect(r.reviews.count).toBe(2);
    expect(r.reviews.avgDoctor).toBe(4); // (5+3)/2
    expect(r.reviews.avgClinic).toBe(4.5); // (4+5)/2
    expect(r.operations).toMatchObject({ avgWaitMinutes: 10, avgConsultationMinutes: 25, delayBroadcasts: 1, completedConsultations: 2 });

    // Credit usage is a clinic resource — never sliced by the doctor filter.
    expect(r.credits.used).toBe(3);
  });

  it("RBAC: manager reads; reception and doctors never see reports (403)", async () => {
    await expect(getReports(db, users.manager, tenantId, { from: FROM, to: TO })).resolves.toMatchObject({ bookings: { total: 8 } });
    await expect(getReports(db, users.reception, tenantId, { from: FROM, to: TO })).rejects.toMatchObject({ status: 403 });
    await expect(getReports(db, users.doctor, tenantId, { from: FROM, to: TO })).rejects.toMatchObject({ status: 403 });
  });

  it("Pro+ tier gate: a Starter clinic is refused with package_limit:reports (403)", async () => {
    await expect(getReports(db, users.owner, starterId, { from: FROM, to: TO })).rejects.toMatchObject({
      status: 403,
      details: expect.arrayContaining([{ field: "reports", reason: "package_limit:reports" }]),
    });
  });

  it("validation: a malformed date and from-after-to are rejected (422); default window resolves", async () => {
    await expect(getReports(db, users.owner, tenantId, { from: "2025-3-1", to: TO })).rejects.toMatchObject({ status: 422 });
    await expect(getReports(db, users.owner, tenantId, { from: TO, to: FROM })).rejects.toMatchObject({ status: 422 });

    // No window → defaults to the current month (shape only; the fixture is in the past).
    const def = await getReports(db, users.owner, tenantId, {});
    expect(def.range.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(def.range.to).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(def.range.from <= def.range.to).toBe(true);
  });

  it("CSV export is reports.export-gated and carries the headline numbers (owner ok, reception 403)", async () => {
    await expect(getReportsForExport(db, users.reception, tenantId, { from: FROM, to: TO })).rejects.toMatchObject({ status: 403 });

    const view = await getReportsForExport(db, users.owner, tenantId, { from: FROM, to: TO });
    const csv = reportsCsv(view, "en");
    expect(csv.startsWith("﻿")).toBe(true); // BOM for Excel
    expect(csv).toContain("Total bookings");
    expect(csv).toContain("Credits used");
    expect(csv).toContain('"600"'); // estimated income

    const ar = reportsCsv(view, "ar");
    expect(ar).toContain("إجمالي الحجوزات");
  });

  it("reportsResponse is snake_cased for the API contract", async () => {
    const view = await getReports(db, users.owner, tenantId, { from: FROM, to: TO });
    const body = reportsResponse(view);
    expect(body).toMatchObject({
      range: { from: FROM, to: TO },
      bookings: { total: 8, by_source: { online: 6 }, by_outcome: { no_show: 2 } },
      no_shows: { repeat_no_show_patients: 1 },
      patients: { new: 2, opt_ins: 2 },
      income: { estimated_egp: 600 },
      operations: { avg_wait_minutes: 10, delay_broadcasts: 1 },
    });
  });
});
