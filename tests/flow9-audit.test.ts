import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getAuditLog, auditResponse } from "../src/audit/read.js";
import { generateClinicExport, requestExportOtp } from "../src/exports/service.js";
import { loadEnv, type Env } from "../src/config/env.js";
import { createDb } from "../src/db/client.js";

const databaseUrl = process.env.DATABASE_URL;
const runtimeRole = process.env.DATABASE_RUNTIME_ROLE ?? "app_runtime";
const describeWithDb = databaseUrl ? describe : describe.skip;

/**
 * Flow 9 · S5 — audit read (role-scoped) + full clinic data export.
 *
 * Audit scope follows permission (04): owner sees the full 24-month trail of
 * every actor; manager + reception see TODAY (every actor); a doctor sees TODAY,
 * her OWN actions only. The export is owner-only, OTP-gated, audited, and
 * founder-notified — and available on ANY tier (this fixture is Free).
 */
describeWithDb("Flow 9 — audit + export (S5)", () => {
  const { db, pool } = createDb(databaseUrl as string, { runtimeRole });
  let env: Env;

  const OWNER_PHONE = "+201000005111";
  const tenantId = randomUUID();
  const branchId = randomUUID();
  const doctorAId = randomUUID();
  const doctorBId = randomUUID();
  const serviceId = randomUUID();
  const users = { owner: randomUUID(), manager: randomUUID(), reception: randomUUID(), doctor: randomUUID(), platform: randomUUID() };
  const p = { p1: randomUUID(), p2: randomUUID() };

  const ownerAccount = () => ({ id: users.owner, phoneE164: OWNER_PHONE });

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

  const actions = (view: { entries: Array<{ action: string }> }) => view.entries.map((e) => e.action);

  beforeAll(async () => {
    env = loadEnv();
    await pool.query("insert into users (id, display_name) values ($1,'F9S5 owner'),($2,'F9S5 manager'),($3,'F9S5 reception'),($4,'F9S5 doctor')", [
      users.owner,
      users.manager,
      users.reception,
      users.doctor,
    ]);
    await pool.query("insert into users (id, display_name, is_platform_admin) values ($1,'3yadti admin', true)", [users.platform]);

    await withTenantTx(tenantId, async (c) => {
      // Free tier — export is available on EVERY tier (unlike reports).
      await c.query("insert into tenants (id, slug, display_name, package_key) values ($1, $2, 'F9S5 Clinic', 'free')", [tenantId, `f9s5-${tenantId.slice(0, 8)}`]);
      for (const role of ["owner", "manager", "reception", "doctor"] as const) {
        await c.query("insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')", [tenantId, users[role], role]);
      }

      // Export fixture: 1 service, 2 doctors, 2 patients (+ profiles), 2 bookings, 1 review.
      await c.query("insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1, $2, 'Main', 'Cairo', '1 St', true)", [branchId, tenantId]);
      await c.query("insert into doctors (id, tenant_id, user_id, slug, display_name, specialty) values ($1, $2, $3, 'dr-a', 'Dr A', 'Dermatology')", [doctorAId, tenantId, users.doctor]);
      await c.query("insert into doctors (id, tenant_id, slug, display_name, specialty) values ($1, $2, 'dr-b', 'Dr B', 'Dermatology')", [doctorBId, tenantId]);
      await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp) values ($1, $2, 'Consult', 30, 200)", [serviceId, tenantId]);
      await c.query("insert into patients (id, display_name) values ($1,'P One'),($2,'P Two')", [p.p1, p.p2]);
      await c.query("insert into patient_clinic_profiles (tenant_id, patient_id, marketing_opt_in) values ($1,$2,true),($1,$3,false)", [tenantId, p.p1, p.p2]);
      await c.query("insert into patient_phones (patient_id, phone_e164) values ($1,'+201111111111'),($2,'+201222222222')", [p.p1, p.p2]);
      const ins = (id: string, patientId: string, state: string, hoursAhead: number) =>
        c.query(
          `insert into appointments (id, tenant_id, branch_id, doctor_id, service_id, patient_id, state, starts_at, ends_at, price_snapshot_egp)
           values ($1,$2,$3,$4,$5,$6,$7, now() + ($8 || ' hours')::interval, now() + ($8 || ' hours')::interval + interval '30 minutes', 200)`,
          [id, tenantId, branchId, doctorAId, serviceId, patientId, state, hoursAhead],
        );
      await ins(randomUUID(), p.p1, "Seen", 0);
      await ins(randomUUID(), p.p2, "Confirmed", 2); // distinct slot — no per-doctor range collision
      await c.query(
        "insert into reviews (tenant_id, doctor_id, doctor_rating, clinic_rating, body, status) values ($1,$2,5,4,'great','published')",
        [tenantId, doctorAId],
      );

      // Audit trail: four entries TODAY (different actors, incl. a platform
      // "view-as"), one OWNER entry 40 days ago (inside the 24-month window).
      const audit = (actor: string, action: string, target: string, age: string) =>
        c.query(
          `insert into audit_logs (tenant_id, actor_user_id, action, target_type, request_id, created_at)
           values ($1,$2,$3,$4,'test', now() - $5::interval)`,
          [tenantId, actor, action, target, age],
        );
      await audit(users.owner, "session.force_close", "clinic_session", "0 days");
      await audit(users.doctor, "queue.seen", "queue_entry", "0 days");
      await audit(users.reception, "walkin.add", "appointment", "0 days");
      await audit(users.platform, "platform.view_as", "clinic", "0 days");
      await audit(users.owner, "billing.cancel", "subscription", "40 days");
    });
  });

  afterAll(async () => {
    await withTenantTx(tenantId, (c) => c.query("delete from tenants where id = $1", [tenantId]));
    await pool.query("delete from patients where id = any($1::uuid[])", [Object.values(p)]);
    await pool.query("delete from users where id = any($1::uuid[])", [Object.values(users)]);
    await pool.end();
  });

  it("owner sees the FULL trail (every actor, 24-month window incl. the 40-day-old row)", async () => {
    const view = await getAuditLog(db, users.owner, tenantId, {});
    expect(view.scope).toBe("full");
    expect(view.ownOnly).toBe(false);
    const acts = actions(view);
    expect(acts).toEqual(expect.arrayContaining(["session.force_close", "queue.seen", "walkin.add", "platform.view_as", "billing.cancel"]));

    // The platform "view-as" surfaces as a platform entry — never invisible.
    const platformEntry = view.entries.find((e) => e.action === "platform.view_as");
    expect(platformEntry?.isPlatform).toBe(true);
    expect(platformEntry?.actorName).toBe("3yadti admin");
  });

  it("manager + reception see TODAY only (every actor); the 40-day-old owner row is hidden", async () => {
    for (const role of ["manager", "reception"] as const) {
      const view = await getAuditLog(db, users[role], tenantId, {});
      expect(view.scope).toBe("today");
      expect(view.ownOnly).toBe(false);
      const acts = actions(view);
      expect(acts).toEqual(expect.arrayContaining(["session.force_close", "queue.seen", "walkin.add", "platform.view_as"]));
      expect(acts).not.toContain("billing.cancel"); // past day → out of the today window
    }
  });

  it("a doctor sees TODAY, her OWN actions only", async () => {
    const view = await getAuditLog(db, users.doctor, tenantId, {});
    expect(view.scope).toBe("today");
    expect(view.ownOnly).toBe(true);
    expect(actions(view)).toEqual(["queue.seen"]);
    expect(view.entries.every((e) => e.actorUserId === users.doctor)).toBe(true);
  });

  it("owner search filters by action/target/actor across the full window", async () => {
    const view = await getAuditLog(db, users.owner, tenantId, { q: "billing" });
    expect(actions(view)).toEqual(["billing.cancel"]);
  });

  it("cross-tenant / non-member audit read → 404", async () => {
    await expect(getAuditLog(db, users.owner, randomUUID(), {})).rejects.toMatchObject({ status: 404 });
  });

  it("validation: a malformed date is rejected (422) for the owner window", async () => {
    await expect(getAuditLog(db, users.owner, tenantId, { from: "2025-3-1" })).rejects.toMatchObject({ status: 422 });
  });

  it("auditResponse is snake_cased for the API contract", async () => {
    const view = await getAuditLog(db, users.owner, tenantId, { q: "force_close" });
    const body = auditResponse(view);
    expect(body).toMatchObject({ scope: "full", own_only: false, range: { from: expect.any(String), to: expect.any(String) } });
    expect(body.entries[0]).toMatchObject({ action: "session.force_close", target_type: "clinic_session", is_platform: false });
    expect(body.entries[0]).toHaveProperty("actor_name", "F9S5 owner");
  });

  it("export is owner-only + OTP-gated; produces the full archive; audited + founder-notified", async () => {
    // Owner-only: reception cannot even mint the export OTP.
    await expect(requestExportOtp(db, env, users.reception, tenantId, OWNER_PHONE)).rejects.toMatchObject({ status: 403 });
    await expect(requestExportOtp(db, env, users.doctor, tenantId, OWNER_PHONE)).rejects.toMatchObject({ status: 403 });

    const ch = await requestExportOtp(db, env, users.owner, tenantId, OWNER_PHONE);
    expect(ch.challengeId).toMatch(/^[0-9a-f-]{36}$/);

    // Wrong code is refused before any data leaves.
    await expect(
      generateClinicExport(db, env, ownerAccount(), tenantId, { challengeId: ch.challengeId, code: "000000" }),
    ).rejects.toMatchObject({ status: 401 });

    const res = await generateClinicExport(db, env, ownerAccount(), tenantId, { challengeId: ch.challengeId, code: env.OTP_DEV_CODE });
    expect(res.counts).toEqual({ services: 1, doctors: 2, patients: 2, bookings: 2, reviews: 1 });
    expect(res.archive.meta.format).toBe("3yadti.clinic-export");
    expect(res.archive.meta.clinic.package_key).toBe("free"); // any tier
    expect(res.archive.services).toHaveLength(1);
    expect(res.archive.patients).toHaveLength(2);
    expect(res.archive.bookings).toHaveLength(2);
    expect(res.archive.reviews).toHaveLength(1);
    expect(res.filename).toMatch(/^3yadti-export-f9s5-.*\.json$/);

    // Audited — a tenant-scoped data.export row.
    const audit = await withTenantTx(tenantId, (c) => c.query("select action from audit_logs where action = 'data.export' and tenant_id = $1", [tenantId]));
    expect(audit.rows).toHaveLength(1);

    // Founder notified — a simulated platform-category ledger row.
    const note = await withTenantTx(tenantId, (c) =>
      c.query("select template_key from notification_messages where category = 'platform' and template_key = 'platform.data_export' and tenant_id = $1", [tenantId]),
    );
    expect(note.rows).toHaveLength(1);

    // The same OTP cannot be replayed (consumed).
    await expect(
      generateClinicExport(db, env, ownerAccount(), tenantId, { challengeId: ch.challengeId, code: env.OTP_DEV_CODE }),
    ).rejects.toMatchObject({ status: 401 });
  });
});
