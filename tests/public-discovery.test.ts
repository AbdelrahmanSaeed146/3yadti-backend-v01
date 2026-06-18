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

describeWithDb("public discovery flow", () => {
  let env: Env;
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let ownerToken = "";
  let tenantId = "";
  let unlistedTenantId = "";
  let doctorSlug = "";
  let serviceId = "";
  const ownerPhone = uniqueEgyptianPhone();
  const clinicSlug = `public-${randomUUID().slice(0, 8)}`;
  const unlistedClinicSlug = `draft-${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    env = loadEnv();
    const database = createDb(env.DATABASE_URL, { runtimeRole: env.DATABASE_RUNTIME_ROLE });
    pool = database.pool;
    app = createApp({ db: database.db, env });
    ownerToken = await operatorToken(ownerPhone);
    tenantId = await createClinic(ownerToken, clinicSlug);
    unlistedTenantId = await createClinic(ownerToken, unlistedClinicSlug);

    await updateProfile(ownerToken, tenantId);
    const branch = await createBranch(ownerToken, tenantId);
    const doctor = await createDoctor(ownerToken, tenantId);
    doctorSlug = doctor.slug;
    const service = await createService(ownerToken, tenantId);
    serviceId = service.id;
    await mapDoctorServices(ownerToken, tenantId, doctor.id, serviceId);
    await replaceAvailability(ownerToken, tenantId, doctor.id, branch.id);
    // Pro plan: this suite adds a second (dermatology) doctor after go-live, which the
    // Free 1-doctor seat cap would otherwise block.
    await saveSubscriptionPlan(ownerToken, tenantId, "pro");
    await completeOnboarding(ownerToken, tenantId);
  }, 30_000);

  afterAll(async () => {
    for (const removedTenantId of [tenantId, unlistedTenantId]) {
      if (removedTenantId) {
        await deleteTenant(pool, removedTenantId);
      }
    }

    await pool.query("delete from users where id in (select user_id from user_phones where phone_e164 = $1)", [ownerPhone]);
    await pool.end();
  }, 30_000);

  it("returns public-safe clinic data with derived specialties and pinned doctor booking context", async () => {
    const response = await app.request(`/v1/public/clinics/${clinicSlug}`);
    const payload = (await response.json()) as {
      clinic: {
        slug: string;
        display_name: string;
        specialties: Array<{ slug: string }>;
        branches: Array<{ name: string }>;
        doctors: Array<{ slug: string; primary_specialty: { slug: string }; services: Array<{ price_egp: number }> }>;
      };
    };

    expect(response.status).toBe(200);
    expect(payload.clinic).toMatchObject({
      slug: clinicSlug,
      display_name: "Public Discovery Clinic",
      branches: [{ name: "Discovery Branch" }],
    });
    expect(payload.clinic.specialties.map((specialty) => specialty.slug)).toEqual(["dentistry"]);
    expect(payload.clinic.doctors).toHaveLength(1);
    expect(payload.clinic.doctors[0]).toMatchObject({
      slug: doctorSlug,
      primary_specialty: { slug: "dentistry" },
      services: [expect.objectContaining({ price_egp: 350 })],
    });
  });

  it("derives public specialty filters from active service-backed doctors only", async () => {
    const dermatologist = await createDoctor(ownerToken, tenantId, "dermatology");
    await mapDoctorServices(ownerToken, tenantId, dermatologist.id, serviceId);

    await expect(publicSpecialtySlugs(clinicSlug)).resolves.toEqual(["dermatology", "dentistry"]);

    await deactivateDoctor(pool, tenantId, dermatologist.id);

    await expect(publicSpecialtySlugs(clinicSlug)).resolves.toEqual(["dentistry"]);
  });

  it("summarizes branch-aware availability and filters by specialty", async () => {
    const response = await app.request(`/v1/public/clinics/${clinicSlug}/availability-summary?specialty=dentistry&from=2026-06-22&days=7`);
    const payload = (await response.json()) as {
      doctors: Array<{ doctor_slug: string; availability: { status: string; date?: string; start_time?: string } }>;
    };

    expect(response.status).toBe(200);
    expect(payload.doctors).toHaveLength(1);
    expect(payload.doctors[0]).toMatchObject({
      doctor_slug: doctorSlug,
      availability: expect.objectContaining({ status: "today", date: "2026-06-22", start_time: "09:00" }),
    });
  });

  it("returns the doctor public page with clinic choices", async () => {
    const response = await app.request(`/v1/public/doctors/${doctorSlug}`);
    const payload = (await response.json()) as {
      doctor: {
        slug: string;
        primary_specialty: { slug: string };
        clinics: Array<{ slug: string; branches: Array<{ name: string }>; services: Array<{ name: string }> }>;
      };
    };

    expect(response.status).toBe(200);
    expect(payload.doctor).toMatchObject({
      slug: doctorSlug,
      primary_specialty: { slug: "dentistry" },
      clinics: [
        {
          slug: clinicSlug,
          branches: [{ name: "Discovery Branch" }],
          services: [{ name: "Public Consultation" }],
        },
      ],
    });
  });

  it("creates a clinic report without requiring login", async () => {
    const response = await app.request("/v1/public/clinic-reports", {
      method: "POST",
      body: JSON.stringify({ clinic_slug: clinicSlug, reason: "wrong_info", details: "Phone number looks outdated" }),
      headers: { "Content-Type": "application/json" },
    });
    const payload = (await response.json()) as { report: { id: string; status: string } };

    expect(response.status).toBe(201);
    expect(payload.report).toEqual({ id: expect.any(String), status: "open", created_at: expect.any(String) });
  });

  it("does not expose draft clinics", async () => {
    const response = await app.request(`/v1/public/clinics/${unlistedClinicSlug}`);

    expect(response.status).toBe(404);
  });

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
      body: JSON.stringify({ display_name: "Public Discovery Clinic", slug }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    const created = (await response.json()) as { clinic: { tenant_id: string } };

    expect(response.status).toBe(201);
    return created.clinic.tenant_id;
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

  async function updateProfile(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/profile`, {
      method: "PATCH",
      body: JSON.stringify({
        display_name: "Public Discovery Clinic",
        contact_phone: "01000000000",
      }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
  }

  async function createBranch(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/branches`, {
      method: "POST",
      body: JSON.stringify({ name: "Discovery Branch", city: "Cairo", address_line: "12 Discovery Street", phone: "01012345678" }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    const payload = (await response.json()) as { branch: { id: string } };

    expect(response.status).toBe(201);
    return payload.branch;
  }

  async function createDoctor(accessToken: string, clinicId: string, primarySpecialtySlug = "dentistry") {
    const slug = `dr-public-${randomUUID().slice(0, 8)}`;
    const response = await app.request(`/v1/operator/clinics/${clinicId}/doctors`, {
      method: "POST",
      body: JSON.stringify({
        slug,
        display_name: "Dr Public",
        primary_specialty_slug: primarySpecialtySlug,
        specialty_slugs: [primarySpecialtySlug],
      }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    const payload = (await response.json()) as { doctor: { id: string; slug: string } };

    expect(response.status).toBe(201);
    return payload.doctor;
  }

  async function createService(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/services`, {
      method: "POST",
      body: JSON.stringify({ name: "Public Consultation", duration_minutes: 30, price_egp: 350 }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    const payload = (await response.json()) as { service: { id: string } };

    expect(response.status).toBe(201);
    return payload.service;
  }

  async function mapDoctorServices(accessToken: string, clinicId: string, doctorId: string, serviceId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/doctors/${doctorId}/services`, {
      method: "PUT",
      body: JSON.stringify({ services: [{ service_id: serviceId }] }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
  }

  async function replaceAvailability(accessToken: string, clinicId: string, doctorId: string, branchId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/doctors/${doctorId}/availability-rules`, {
      method: "PUT",
      body: JSON.stringify({
        rules: [{ branch_id: branchId, day_of_week: 1, start_time: "09:00", end_time: "13:00", slot_duration_minutes: 30 }],
      }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
  }

  async function completeOnboarding(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/onboarding:complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    expect(response.status).toBe(200);
  }

  async function publicSpecialtySlugs(slug: string) {
    const response = await app.request(`/v1/public/clinics/${slug}`);
    const payload = (await response.json()) as { clinic: { specialties: Array<{ slug: string }> } };

    expect(response.status).toBe(200);
    return payload.clinic.specialties.map((specialty) => specialty.slug);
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

async function deactivateDoctor(pool: pg.Pool, tenantId: string, doctorId: string) {
  const client = await pool.connect();

  try {
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
    await client.query("update doctors set status = 'hidden', updated_at = now() where id = $1", [doctorId]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}
