import { randomUUID } from "node:crypto";

import "dotenv/config";
import type pg from "pg";

import { loadEnv } from "../config/env.js";
import { createPgPool } from "../db/client.js";

/**
 * Flow 8 — targeted TestSprite E2E fixture (THROWAWAY).
 *
 * Seeds ONE disposable operator clinic into whatever DB DATABASE_URL points at
 * (run against PROD via `railway run --service api npx tsx src/seeds/flow8-e2e.ts`)
 * so the TestSprite browser can log in as the owner (phone + OTP dev code) and
 * exercise the six Flow-8 operator screens — Services, Team, Requests, Reviews,
 * Settings, My account — against the deployed backend.
 *
 * Everything uses FIXED ids/phones under a recognisable `f8e2e` namespace, so the
 * script is idempotent (purge-then-seed) and `--purge` cleans it up completely.
 * It touches NOTHING outside the fixed tenant + the four fixed users.
 *
 *   seed   (default):  npx tsx src/seeds/flow8-e2e.ts
 *   purge:             npx tsx src/seeds/flow8-e2e.ts --purge
 */

const TENANT_ID = "f8e2e000-0000-4000-8000-000000000001";
const SLUG = "f8e2e-clinic";

const USERS = {
  owner: { id: "f8e2e000-0000-4000-8000-0000000000a1", phone: "+201000000801", name: "مالك العيادة" },
  manager: { id: "f8e2e000-0000-4000-8000-0000000000a2", phone: "+201000000802", name: "مدير العيادة" },
  reception: { id: "f8e2e000-0000-4000-8000-0000000000a3", phone: "+201000000803", name: "موظف الاستقبال" },
  doctor: { id: "f8e2e000-0000-4000-8000-0000000000a4", phone: "+201000000804", name: "د. سلمى" },
} as const;

const ALL_PHONES = Object.values(USERS).map((u) => u.phone);
const ALL_USER_IDS = Object.values(USERS).map((u) => u.id);

const env = loadEnv();
const pool = createPgPool(env.DATABASE_URL, { runtimeRole: env.DATABASE_RUNTIME_ROLE });

const today = () => new Date().toISOString().slice(0, 10);
const addDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

async function withTenantTx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [TENANT_ID]);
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

/** Remove the fixture entirely. Tenant delete cascades to all tenant-scoped rows
 *  (memberships, branches, services, doctors, availability, reviews, requests). */
async function purge() {
  await withTenantTx((c) => c.query("delete from tenants where id = $1", [TENANT_ID]));
  // Global rows (no tenant RLS) — clear OTP challenges by phone, then users (cascades phones/sessions/emails).
  await pool.query("delete from otp_challenges where phone_e164 = any($1::text[])", [ALL_PHONES]);
  await pool.query("delete from user_phones where phone_e164 = any($1::text[])", [ALL_PHONES]);
  await pool.query("delete from users where id = any($1::uuid[])", [ALL_USER_IDS]);
}

async function seed() {
  // 1) Global: users + verified primary phones (so OTP login resolves to them).
  for (const u of Object.values(USERS)) {
    await pool.query("insert into users (id, display_name) values ($1, $2)", [u.id, u.name]);
    await pool.query(
      "insert into user_phones (user_id, phone_e164, is_primary, verified_at) values ($1, $2, true, now())",
      [u.id, u.phone],
    );
  }

  const branchId = randomUUID();
  const doctorId = randomUUID();
  const svcActiveA = randomUUID();
  const svcActiveB = randomUUID();
  const svcHidden = randomUUID();

  await withTenantTx(async (c) => {
    // 2) Tenant — onboarding complete, package 'pro' (Flow-8 features unlocked;
    //    branches stay premium-locked so the upgrade-wall UI is exercised too).
    await c.query(
      `insert into tenants (id, slug, display_name, package_key, specialty, contact_phone_e164, announcement, onboarding_completed_at)
       values ($1, $2, 'عيادة الاختبار', 'pro', 'الجلدية', $3, 'مرحبًا بكم في عيادتنا — نخدمكم بكل عناية.', now())`,
      [TENANT_ID, SLUG, USERS.owner.phone],
    );

    // 3) Memberships — four loginable roles.
    for (const role of ["owner", "manager", "reception", "doctor"] as const) {
      await c.query(
        "insert into clinic_memberships (tenant_id, user_id, role_key, status) values ($1, $2, $3, 'active')",
        [TENANT_ID, USERS[role].id, role],
      );
    }

    // 4) Branch (primary).
    await c.query(
      "insert into branches (id, tenant_id, name, city, address_line, is_primary) values ($1, $2, 'الفرع الرئيسي', 'القاهرة', 'شارع التحرير ١', true)",
      [branchId, TENANT_ID],
    );

    // 5) Services — two active + one hidden (Services screen list/hide states).
    await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp, status) values ($1,$2,'كشف عام',30,200,'active')", [svcActiveA, TENANT_ID]);
    await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp, status) values ($1,$2,'متابعة',20,120,'active')", [svcActiveB, TENANT_ID]);
    await c.query("insert into services (id, tenant_id, name, duration_minutes, price_egp, status) values ($1,$2,'استشارة (مخفية)',15,0,'hidden')", [svcHidden, TENANT_ID]);

    // 6) Doctor (linked to the doctor user) + availability + service mapping.
    await c.query(
      "insert into doctors (id, tenant_id, user_id, slug, display_name, specialty, status) values ($1,$2,$3,'dr-salma',$4,'الجلدية','active')",
      [doctorId, TENANT_ID, USERS.doctor.id, USERS.doctor.name],
    );
    for (const dow of [0, 1, 2, 3, 4]) {
      await c.query(
        "insert into availability_rules (tenant_id, doctor_id, branch_id, day_of_week, start_time, end_time, slot_duration_minutes) values ($1,$2,$3,$4,'10:00','16:00',30)",
        [TENANT_ID, doctorId, branchId, dow],
      );
    }
    for (const sid of [svcActiveA, svcActiveB]) {
      await c.query("insert into doctor_services (doctor_id, service_id, tenant_id) values ($1,$2,$3)", [doctorId, sid, TENANT_ID]);
    }

    // 7) Reviews — one doctor-tied + one clinic-only, both published.
    await c.query(
      `insert into reviews (tenant_id, doctor_id, patient_display_name, doctor_rating, clinic_rating, body, status)
       values ($1,$2,'مريض موثّق',5,5,'طبيبة ممتازة وخدمة راقية.','published')`,
      [TENANT_ID, doctorId],
    );
    await c.query(
      `insert into reviews (tenant_id, doctor_id, patient_display_name, clinic_rating, body, status)
       values ($1,null,'مريض موثّق',4,'مكان نظيف ومنظم.','published')`,
      [TENANT_ID],
    );

    // 8) Several pending availability-change requests raised by the doctor
    //    (Requests inbox). Multiple so the execute/decline E2E cases each have
    //    their own request to consume without starving the view/validation cases.
    const reasons = ["حضور مؤتمر طبي", "سفر عائلي", "إجازة قصيرة", "ظرف طارئ", "موعد شخصي"];
    for (let i = 0; i < reasons.length; i += 1) {
      const start = addDays(3 + i * 2);
      const end = addDays(4 + i * 2);
      const payload = {
        kind: "day_off",
        startDate: start,
        endDate: end,
        dates: [start, end],
        branchIds: [branchId],
        startTime: null,
        endTime: null,
        slotDurationMinutes: null,
        reason: reasons[i],
        affectedBookingIds: [],
      };
      await c.query(
        `insert into operator_requests (tenant_id, type, status, requested_by_user_id, doctor_id, target_kind, payload, cost_preview, last_pinged_at)
         values ($1,'availability_change','pending',$2,$3,'availability_exception',$4::jsonb,$5::jsonb, now())`,
        [TENANT_ID, USERS.doctor.id, doctorId, JSON.stringify(payload), JSON.stringify({ affected: 0 })],
      );
    }
  });
}

try {
  const mode = process.argv.includes("--purge") ? "purge" : "seed";
  if (mode === "purge") {
    await purge();
    console.log(JSON.stringify({ status: "purged", tenantId: TENANT_ID, slug: SLUG, phones: ALL_PHONES }, null, 2));
  } else {
    await purge(); // idempotent: clear any prior run first
    await seed();
    console.log(
      JSON.stringify(
        {
          status: "seeded",
          tenantId: TENANT_ID,
          slug: SLUG,
          otpDevCode: "123456",
          logins: Object.fromEntries(Object.entries(USERS).map(([role, u]) => [role, u.phone])),
          screens: ["services", "team", "requests", "reviews", "settings", "account"],
        },
        null,
        2,
      ),
    );
  }
} finally {
  await pool.end();
}
