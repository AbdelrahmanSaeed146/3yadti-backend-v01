import { randomUUID } from "node:crypto";

import "dotenv/config";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { loadEnv, type Env } from "../src/config/env.js";
import { createDb } from "../src/db/client.js";

const databaseUrl = process.env.DATABASE_URL;
const jwtSecret = process.env.JWT_SECRET;
const describeWithDb = databaseUrl && jwtSecret ? describe : describe.skip;

describeWithDb("operator onboarding flow", () => {
  let env: Env;
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let ownerToken = "";
  let outsiderToken = "";
  let tenantId = "";
  const ownerPhone = uniqueEgyptianPhone();
  const outsiderPhone = uniqueEgyptianPhone();
  const clinicSlug = `setup-${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    env = loadEnv();
    const database = createDb(env.DATABASE_URL, { runtimeRole: env.DATABASE_RUNTIME_ROLE });
    pool = database.pool;
    app = createApp({ db: database.db, env });
    ownerToken = await operatorToken(ownerPhone);
    outsiderToken = await operatorToken(outsiderPhone);
    tenantId = await createClinic(ownerToken, clinicSlug);
  });

  afterAll(async () => {
    if (tenantId) {
      await deleteTenant(pool, tenantId);
    }

    await pool.query("delete from users where id in (select user_id from user_phones where phone_e164 = any($1::text[]))", [[ownerPhone, outsiderPhone]]);
    await pool.end();
  });

  it("tracks onboarding gaps until the clinic has branch, doctor, service mapping, and availability", async () => {
    await expect(updateProfile(ownerToken, tenantId)).resolves.toMatchObject({
      clinic: {
        tenant_id: tenantId,
        display_name: "Setup Clinic Updated",
        specialty: null,
        specialties: [],
        contact_phone_e164: "+201000000000",
      },
    });
    await expect(updateProfileWithManualSpecialties(ownerToken, tenantId)).resolves.toBe(400);
    await expect(savePaymentMethods(ownerToken, tenantId)).resolves.toMatchObject({
      clinic: { payment_methods: [{ kind: "cash", enabled: true }] },
    });
    await expect(saveSubscription(ownerToken, tenantId)).resolves.toMatchObject({
      clinic: { package_key: "pro", promo_code: "FOUNDING100", card_on_file: true },
    });

    const initialStatus = await getOnboarding(ownerToken, tenantId);

    expect(initialStatus.onboarding).toMatchObject({
      is_complete: false,
      missing_steps: ["branch", "doctor", "service", "doctor_service", "availability"],
    });

    const branch = await createBranch(ownerToken, tenantId);
    const doctor = await createDoctor(ownerToken, tenantId);
    const service = await createService(ownerToken, tenantId);

    expect(doctor).toMatchObject({
      specialty: "Dentistry",
      primary_specialty: { slug: "dentistry", name_en: "Dentistry" },
      specialties: [{ slug: "dentistry", name_en: "Dentistry" }],
    });
    await expect(ownerDoctorUserId(pool, tenantId, doctor.id)).resolves.toBe(await ownerUserId(pool, ownerPhone));

    await expect(mapDoctorServices(ownerToken, tenantId, doctor.id, service.id)).resolves.toMatchObject({
      services: [{ doctor_id: doctor.id, service_id: service.id }],
    });
    await expect(getDoctorServices(ownerToken, tenantId, doctor.id)).resolves.toMatchObject({
      services: [{ doctor_id: doctor.id, service_id: service.id }],
    });
    await expect(replaceAvailability(ownerToken, tenantId, doctor.id, branch.id)).resolves.toMatchObject({
      rules: [{ doctor_id: doctor.id, branch_id: branch.id, day_of_week: 1 }],
    });
    await expect(getAvailability(ownerToken, tenantId, doctor.id)).resolves.toMatchObject({
      rules: [{ doctor_id: doctor.id, branch_id: branch.id, day_of_week: 1 }],
    });

    const completedStatus = await getOnboarding(ownerToken, tenantId);

    expect(completedStatus.onboarding).toMatchObject({
      is_complete: true,
      missing_steps: [],
      counts: {
        branches: 1,
        doctors: 1,
        services: 1,
        doctor_services: 1,
        availability_rules: 1,
      },
      clinic: {
        specialty: "Dentistry",
        specialties: [{ slug: "dentistry", name_en: "Dentistry" }],
      },
    });

    await expect(completeOnboarding(ownerToken, tenantId)).resolves.toMatchObject({
      onboarding: {
        is_complete: true,
        clinic: {
          tenant_id: tenantId,
          package_key: "pro",
          onboarding_completed_at: expect.any(String),
        },
      },
    });
  }, 20_000);

  it("hides another tenant's onboarding resources from an unrelated operator", async () => {
    const response = await app.request(`/v1/operator/clinics/${tenantId}/onboarding`, {
      headers: { Authorization: `Bearer ${outsiderToken}` },
    });

    expect(response.status).toBe(404);
  });

  it("blocks go-live when doctor count exceeds the selected plan, and unblocks after upgrade", async () => {
    const capSlug = `cap-${randomUUID().slice(0, 8)}`;
    const capTenantId = await createClinic(ownerToken, capSlug);

    try {
      // Free plan selected up front. Two doctors created during onboarding are allowed
      // (per-create caps would trap the wizard); the plan is enforced at go-live.
      await saveSubscriptionPlan(ownerToken, capTenantId, "free");

      const freeStatus = await getOnboarding(ownerToken, capTenantId);
      expect(freeStatus.onboarding.clinic).toMatchObject({
        package_key: "free",
        entitlements: { features: { whatsapp_automation: false, waitlist: false }, limits: { max_doctors: 1, max_branches: 1 } },
      });

      const branch = await createBranch(ownerToken, capTenantId);
      const firstDoctor = await createDoctor(ownerToken, capTenantId);
      const secondDoctor = await createDoctor(ownerToken, capTenantId);
      const service = await createService(ownerToken, capTenantId);
      await mapDoctorServices(ownerToken, capTenantId, firstDoctor.id, service.id);
      await mapDoctorServices(ownerToken, capTenantId, secondDoctor.id, service.id);
      await replaceAvailability(ownerToken, capTenantId, firstDoctor.id, branch.id);

      const blocked = await app.request(`/v1/operator/clinics/${capTenantId}/onboarding:complete`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      expect(blocked.status).toBe(403);
      const blockedBody = (await blocked.json()) as { error: { code: string; details?: Array<{ field: string; reason: string }> } };
      expect(blockedBody.error.code).toBe("forbidden");
      expect(blockedBody.error.details).toContainEqual({ field: "doctor", reason: "package_limit:1" });

      // Treat the paid plan as confirmed (payment assumed successful) → go-live succeeds.
      await saveSubscriptionPlan(ownerToken, capTenantId, "pro");
      await expect(completeOnboarding(ownerToken, capTenantId)).resolves.toMatchObject({
        onboarding: {
          is_complete: true,
          clinic: { package_key: "pro", entitlements: { features: { waitlist: true, reports: true } } },
        },
      });
    } finally {
      await deleteTenant(pool, capTenantId);
    }
  }, 20_000);

  async function operatorToken(phoneE164: string) {
    const challengeResponse = await app.request("/v1/auth/otp/request", {
      method: "POST",
      body: JSON.stringify({ phone: phoneE164, surface: "operator", purpose: "operator_login" }),
      headers: { "Content-Type": "application/json" },
    });
    const challenge = (await challengeResponse.json()) as { challenge_id: string };

    const sessionResponse = await app.request("/v1/auth/otp/verify", {
      method: "POST",
      body: JSON.stringify({ challenge_id: challenge.challenge_id, code: env.OTP_DEV_CODE, surface: "operator" }),
      headers: { "Content-Type": "application/json" },
    });
    const session = (await sessionResponse.json()) as { access_token: string };

    return session.access_token;
  }

  async function createClinic(accessToken: string, slug: string) {
    const response = await app.request("/v1/operator/clinics", {
      method: "POST",
      body: JSON.stringify({ display_name: "Onboarding Clinic", slug }),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
    });
    const created = (await response.json()) as { clinic: { tenant_id: string } };

    return created.clinic.tenant_id;
  }

  async function getOnboarding(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/onboarding`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    expect(response.status).toBe(200);
    return response.json() as Promise<{
      onboarding: {
        is_complete: boolean;
        missing_steps: string[];
        counts: Record<string, number>;
        clinic?: Record<string, unknown>;
      };
    }>;
  }

  async function updateProfile(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/profile`, {
      method: "PATCH",
      body: JSON.stringify({
        display_name: "Setup Clinic Updated",
        contact_phone: "01000000000",
      }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
    return response.json();
  }

  async function updateProfileWithManualSpecialties(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/profile`, {
      method: "PATCH",
      body: JSON.stringify({
        display_name: "Manual Specialty Attempt",
        specialty_slugs: ["dermatology"],
        contact_phone: "01000000000",
      }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });

    return response.status;
  }

  async function savePaymentMethods(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/payment-methods`, {
      method: "PUT",
      body: JSON.stringify({ methods: [{ kind: "cash", enabled: true }] }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
    return response.json();
  }

  async function saveSubscription(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/subscription-selection`, {
      method: "PUT",
      body: JSON.stringify({ package_key: "pro", promo_code: "FOUNDING100", card_on_file: true }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
    return response.json();
  }

  async function saveSubscriptionPlan(accessToken: string, clinicId: string, packageKey: "free" | "starter" | "pro" | "premium") {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/subscription-selection`, {
      method: "PUT",
      body: JSON.stringify({ package_key: packageKey, card_on_file: packageKey !== "free" }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
    return response.json();
  }

  async function completeOnboarding(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/onboarding:complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    expect(response.status).toBe(200);
    return response.json();
  }

  async function createBranch(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/branches`, {
      method: "POST",
      body: JSON.stringify({
        name: "Main Branch",
        city: "Cairo",
        address_line: "12 Test Street",
        phone: "01012345678",
      }),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
    });
    const payload = (await response.json()) as { branch: { id: string } };

    expect(response.status).toBe(201);
    return payload.branch;
  }

  async function createDoctor(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/doctors`, {
      method: "POST",
      body: JSON.stringify({
        slug: `dr-${randomUUID().slice(0, 8)}`,
        display_name: "Dr Flow",
        primary_specialty_slug: "dentistry",
        specialty_slugs: ["dentistry"],
        attach_owner: true,
      }),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
    });
    const payload = (await response.json()) as { doctor: { id: string } & Record<string, unknown> };

    expect(response.status).toBe(201);
    return payload.doctor;
  }

  async function createService(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/services`, {
      method: "POST",
      body: JSON.stringify({ name: `Consultation ${randomUUID().slice(0, 8)}`, duration_minutes: 30, price_egp: 300 }),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
    });
    const payload = (await response.json()) as { service: { id: string } };

    expect(response.status).toBe(201);
    return payload.service;
  }

  async function mapDoctorServices(accessToken: string, clinicId: string, doctorId: string, serviceId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/doctors/${doctorId}/services`, {
      method: "PUT",
      body: JSON.stringify({ services: [{ service_id: serviceId }] }),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
    });

    expect(response.status).toBe(200);
    return response.json();
  }

  async function getDoctorServices(accessToken: string, clinicId: string, doctorId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/doctors/${doctorId}/services`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    expect(response.status).toBe(200);
    return response.json();
  }

  async function replaceAvailability(accessToken: string, clinicId: string, doctorId: string, branchId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/doctors/${doctorId}/availability-rules`, {
      method: "PUT",
      body: JSON.stringify({
        rules: [{ branch_id: branchId, day_of_week: 1, start_time: "09:00", end_time: "13:00", slot_duration_minutes: 30 }],
      }),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
    });

    expect(response.status).toBe(200);
    return response.json();
  }

  async function getAvailability(accessToken: string, clinicId: string, doctorId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/doctors/${doctorId}/availability-rules`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    expect(response.status).toBe(200);
    return response.json();
  }
});

function uniqueEgyptianPhone() {
  const numericSuffix = randomUUID().replace(/\D/g, "").padEnd(8, "0").slice(0, 8);
  return `+2011${numericSuffix}`;
}

async function deleteTenant(pool: pg.Pool, removedTenantId: string) {
  const client = await pool.connect();

  try {
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [removedTenantId]);
    await client.query("delete from tenants where id = $1", [removedTenantId]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function ownerUserId(pool: pg.Pool, phoneE164: string) {
  const rows = await pool.query("select user_id from user_phones where phone_e164 = $1 limit 1", [phoneE164]);
  return rows.rows[0]?.user_id;
}

async function ownerDoctorUserId(pool: pg.Pool, tenantId: string, doctorId: string) {
  const client = await pool.connect();

  try {
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
    const rows = await client.query("select user_id from doctors where id = $1 limit 1", [doctorId]);
    await client.query("commit");
    return rows.rows[0]?.user_id;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}
