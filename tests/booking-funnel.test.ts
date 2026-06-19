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

type SessionHandle = { sessionId: string; token: string };

describeWithDb("patient booking funnel (Flow 3)", () => {
  let env: Env;
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let ownerToken = "";
  let tenantId = "";
  let doctorAId = "";
  let doctorBId = "";
  let branchId = "";
  let serviceId = "";
  let longServiceId = "";
  const ownerPhone = uniquePhone();
  const clinicSlug = `book-${randomUUID().slice(0, 8)}`;
  const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  // A separate, otherwise-untouched day for the service-duration overlap test.
  const day2 = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  const usedPhones: string[] = [ownerPhone];

  beforeAll(async () => {
    env = loadEnv();
    const database = createDb(env.DATABASE_URL, { runtimeRole: env.DATABASE_RUNTIME_ROLE });
    pool = database.pool;
    app = createApp({ db: database.db, env });

    ownerToken = await operatorToken(ownerPhone);
    tenantId = await createClinic(ownerToken, clinicSlug);
    await updateProfile(ownerToken, tenantId);
    const branch = await createBranch(ownerToken, tenantId);
    branchId = branch.id;
    const service = await createService(ownerToken, tenantId, "Booking Consultation", 30, 350);
    serviceId = service.id;
    const longService = await createService(ownerToken, tenantId, "Booking Long Procedure", 60, 900);
    longServiceId = longService.id;

    const doctorA = await createDoctor(ownerToken, tenantId);
    const doctorB = await createDoctor(ownerToken, tenantId);
    doctorAId = doctorA.id;
    doctorBId = doctorB.id;

    for (const doctorId of [doctorAId, doctorBId]) {
      await mapDoctorService(ownerToken, tenantId, doctorId, serviceId);
      await replaceAvailability(ownerToken, tenantId, doctorId, branchId);
    }

    await saveSubscriptionPlan(ownerToken, tenantId, "pro"); // pro: waitlist + multi-doctor seats
    await completeOnboarding(ownerToken, tenantId);
  }, 60_000);

  afterAll(async () => {
    if (tenantId) {
      await deleteTenant(pool, tenantId);
    }
    await pool.query("delete from patients where id in (select patient_id from patient_phones where phone_e164 = any($1))", [usedPhones]);
    await pool.query("delete from users where id in (select user_id from user_phones where phone_e164 = any($1))", [usedPhones]);
    await pool.query("delete from otp_challenges where phone_e164 = any($1)", [usedPhones]);
    await pool.end();
  }, 30_000);

  it("books a full guest funnel: pinned context, hold, OTP, confirm, ledger row", async () => {
    const phone = trackPhone(uniquePhone());
    const session = await createSession(doctorAId);
    expect(session.nextStep).toBe("branch");

    const slots = await freeSlots(session, day);
    expect(slots.length).toBeGreaterThan(0);

    const hold = await createHold(session, slots[0]!.starts_at);
    expect(hold.status).toBe(201);

    const patient = await patchPatient(session, { phone, name: "Sara" });
    expect(patient.otp_required).toBe(true);

    await requestOtp(session);
    const verified = await verifyOtp(session, env.OTP_DEV_CODE);
    expect(verified.status).toBe("awaiting_confirm");

    const confirm = await confirmBooking(session, randomUUID());
    expect(confirm.status).toBe(201);
    expect(confirm.body.manage_token).toEqual(expect.any(String));
    expect(confirm.body.ticket_number).toBeGreaterThanOrEqual(1);
    expect(confirm.body.price_snapshot_egp).toBe(350);

    const ledger = await adminExec(
      "select 1 from notification_messages where appointment_id = $1 and template_key = 'booking_confirmation'",
      [confirm.body.appointment_id],
    );
    expect(ledger.rowCount).toBe(1);
  });

  it("returns the cached result when confirm is retried with the same Idempotency-Key", async () => {
    const phone = trackPhone(uniquePhone());
    const session = await readyToConfirm(doctorAId, phone, 1);
    const key = randomUUID();

    const first = await confirmBooking(session, key);
    const second = await confirmBooking(session, key);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.appointment_id).toBe(first.body.appointment_id);
  });

  it("rejects confirm when the pencil hold has expired", async () => {
    const phone = trackPhone(uniquePhone());
    const session = await readyToConfirm(doctorAId, phone, 2);

    await adminExec("update appointment_holds set expires_at = now() - interval '1 minute' where booking_session_id = $1", [session.sessionId]);

    const confirm = await confirmBooking(session, randomUUID());
    expect(confirm.status).toBe(409);
    expect(confirm.body.error?.details?.[0]).toMatchObject({ field: "hold", reason: "expired" });
  });

  it("lets only one of two concurrent holds win the same slot", async () => {
    const sessionA = await createSession(doctorAId);
    const sessionB = await createSession(doctorAId);
    const slots = await freeSlots(sessionA, day);
    const target = slots[3]!.starts_at;

    const [resultA, resultB] = await Promise.all([createHold(sessionA, target), createHold(sessionB, target)]);
    const statuses = [resultA.status, resultB.status].sort();
    expect(statuses).toEqual([201, 409]);
  });

  it("blocks holding a slot that already has a confirmed appointment", async () => {
    const phone = trackPhone(uniquePhone());
    const session = await createSession(doctorAId);
    const slots = await freeSlots(session, day);
    const target = slots[4]!.starts_at;

    await createHold(session, target);
    await patchPatient(session, { phone, name: "Mona" });
    await requestOtp(session);
    await verifyOtp(session, env.OTP_DEV_CODE);
    const confirm = await confirmBooking(session, randomUUID());
    expect(confirm.status).toBe(201);

    const other = await createSession(doctorAId);
    const blocked = await createHold(other, target);
    expect(blocked.status).toBe(409);
  });

  it("reserves the full service duration: a 30-min slot inside a 60-min booking is not bookable", async () => {
    // A 60-minute service held on an otherwise-empty day reserves a full 60-min range.
    const longSession = await createSession(doctorAId);
    const longFree = (await requestSlots(longSession, day2, longServiceId)).filter((slot) => slot.state === "free");
    expect(longFree.length).toBeGreaterThan(0);
    const longStart = longFree[0]!.starts_at;

    const longHold = await createHoldFor(longSession, longStart, longServiceId);
    expect(longHold.status).toBe(201);

    // The 30-min grid slot 30 minutes into that block sits inside the reserved range.
    const spannedStart = new Date(new Date(longStart).getTime() + 30 * 60_000).toISOString();
    const probe = await createSession(doctorAId);
    const shortSlots = await requestSlots(probe, day2, serviceId);
    const spanned = shortSlots.find((slot) => slot.starts_at === spannedStart);
    expect(spanned).toBeDefined();
    expect(spanned?.state).not.toBe("free");

    // Holding that overlapping 30-min slot is rejected as a conflict (range exclusion).
    const conflict = await createHoldFor(probe, spannedStart, serviceId);
    expect(conflict.status).toBe(409);
  });

  it("blocks the same person booking an overlapping time at another doctor (per person, not per phone)", async () => {
    const phone = trackPhone(uniquePhone());
    const slots = await freeSlots(await createSession(doctorAId), day);
    const target = slots[5]!.starts_at;

    const first = await bookSlotAt(doctorAId, target, phone, "Hala");
    expect(first.status).toBe(201);

    // same phone, same instant, different doctor -> per-person overlap.
    const second = await createSession(doctorBId);
    await createHold(second, target);
    await patchPatient(second, { phone, name: "Hala" });
    await requestOtp(second);
    await verifyOtp(second, env.OTP_DEV_CODE);
    const confirm = await confirmBooking(second, randomUUID());

    expect(confirm.status).toBe(422);
    expect(confirm.body.error?.details?.[0]).toMatchObject({ field: "slot", reason: "person_overlap" });
  });

  it("blocks the 4th active booking for one phone at one clinic on one day (anti-hoarding)", async () => {
    const phone = trackPhone(uniquePhone());
    const slots = await freeSlots(await createSession(doctorAId), day);
    const targets = slots.filter((slot) => slot.state === "free").slice(6, 10).map((slot) => slot.starts_at);
    expect(targets.length).toBe(4);

    for (let index = 0; index < 3; index += 1) {
      const booked = await bookSlotAt(doctorAId, targets[index]!, phone, "Omar");
      expect(booked.status).toBe(201);
    }

    const fourth = await bookSlotAt(doctorAId, targets[3]!, phone, "Omar");
    expect(fourth.status).toBe(422);
    expect(fourth.body.error?.details?.[0]).toMatchObject({ field: "booking", reason: "booking_cap_exceeded" });
  });

  it("books a dependent inline with a single OTP and creates a dependent record", async () => {
    const phone = trackPhone(uniquePhone());
    const slots = await freeSlots(await createSession(doctorAId), day);
    const session = await createSession(doctorAId);

    await createHold(session, slots[11]!.starts_at);
    await patchPatient(session, { phone, name: "Parent", whoFor: "dependent", dependent: { name: "Lina", dob: "2018-04-01" } });
    await requestOtp(session);
    await verifyOtp(session, env.OTP_DEV_CODE);
    const confirm = await confirmBooking(session, randomUUID());

    expect(confirm.status).toBe(201);
    // The dependent patient carries the account-holder's phone (resolveBookingPatient
    // attaches the phone to the dependent's patient row), and a dependents row links
    // it to the guardian — so the dependent patient is both phone-bearing and a dependent.
    const dependent = await pool.query(
      "select 1 from dependents d join patient_phones p on p.patient_id = d.patient_id where p.phone_e164 = $1",
      [phone],
    );
    expect(dependent.rowCount).toBeGreaterThanOrEqual(1);
  });

  it("allows waitlist join on Pro and blocks it on Free with 402", async () => {
    const phone = trackPhone(uniquePhone());
    const session = await createSession(doctorAId);
    await patchPatient(session, { phone, name: "Yasmin" });
    await requestOtp(session);
    await verifyOtp(session, env.OTP_DEV_CODE);

    const onPro = await joinWaitlist(session, day);
    expect(onPro.status).toBe(201);
    expect(onPro.body.position).toBeGreaterThanOrEqual(1);

    // Flip to Free and prove the tier gate.
    await adminExec("update tenants set package_key = 'free' where id = $1", [tenantId]);
    const freePhone = trackPhone(uniquePhone());
    const freeSession = await createSession(doctorBId);
    await patchPatient(freeSession, { phone: freePhone, name: "Nour" });
    await requestOtp(freeSession);
    await verifyOtp(freeSession, env.OTP_DEV_CODE);
    const blocked = await joinWaitlist(freeSession, day);
    expect(blocked.status).toBe(402);

    await adminExec("update tenants set package_key = 'pro' where id = $1", [tenantId]);
  });

  /* ------------------------------- helpers ------------------------------- */

  function trackPhone(phone: string) {
    usedPhones.push(phone);
    return phone;
  }

  // Mutate RLS-protected rows as the tenant. The shared pool runs as app_runtime;
  // without app.tenant_id set, FORCE RLS silently filters these writes to 0 rows
  // (same set_config pattern the deleteTenant helper uses).
  async function adminExec(text: string, params: unknown[]) {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      const result = await client.query(text, params);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async function readyToConfirm(doctorId: string, phone: string, slotIndex: number): Promise<SessionHandle> {
    const probe = await createSession(doctorId);
    const slots = await freeSlots(probe, day);
    const session = await createSession(doctorId);
    await createHold(session, slots[slotIndex]!.starts_at);
    await patchPatient(session, { phone, name: "Test" });
    await requestOtp(session);
    await verifyOtp(session, env.OTP_DEV_CODE);
    return session;
  }

  async function bookSlotAt(doctorId: string, startsAt: string, phone: string, name: string) {
    const session = await createSession(doctorId);
    await createHold(session, startsAt);
    await patchPatient(session, { phone, name });
    await requestOtp(session);
    await verifyOtp(session, env.OTP_DEV_CODE);
    return confirmBooking(session, randomUUID());
  }

  async function createSession(doctorId: string) {
    const response = await app.request("/v1/public/booking-sessions", {
      method: "POST",
      body: JSON.stringify({ clinic_slug: clinicSlug, doctor_id: doctorId }),
      headers: { "Content-Type": "application/json" },
    });
    const body = (await response.json()) as { session_id: string; session_token: string; next_step: string };
    expect(response.status).toBe(201);
    return { sessionId: body.session_id, token: body.session_token, nextStep: body.next_step } as SessionHandle & { nextStep: string };
  }

  async function requestSlots(session: SessionHandle, queryDay: string, svcId: string) {
    const response = await app.request(
      `/v1/public/booking-sessions/${session.sessionId}/slots?day=${queryDay}&service_id=${svcId}&branch_id=${branchId}`,
      { headers: { Authorization: `Bearer ${session.token}` } },
    );
    const body = (await response.json()) as { slots: Array<{ starts_at: string; state: string }> };
    expect(response.status).toBe(200);
    return body.slots;
  }

  async function freeSlots(session: SessionHandle, queryDay: string) {
    const slots = await requestSlots(session, queryDay, serviceId);
    return slots.filter((slot) => slot.state === "free");
  }

  async function createHoldFor(session: SessionHandle, startsAt: string, svcId: string) {
    const response = await app.request(`/v1/public/booking-sessions/${session.sessionId}/holds`, {
      method: "POST",
      body: JSON.stringify({ service_id: svcId, branch_id: branchId, starts_at: startsAt }),
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
    });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
  }

  function createHold(session: SessionHandle, startsAt: string) {
    return createHoldFor(session, startsAt, serviceId);
  }

  async function patchPatient(
    session: SessionHandle,
    input: { phone: string; name: string; whoFor?: "me" | "dependent"; dependent?: { name: string; dob?: string } },
  ) {
    const response = await app.request(`/v1/public/booking-sessions/${session.sessionId}/patient`, {
      method: "PATCH",
      body: JSON.stringify({
        phone: input.phone,
        name: input.name,
        dob: "1990-01-01",
        who_for: input.whoFor ?? "me",
        ...(input.dependent ? { dependent: input.dependent } : {}),
        consent: true,
        marketing_opt_in: false,
      }),
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
    });
    const body = (await response.json()) as { otp_required: boolean };
    expect(response.status).toBe(200);
    return body;
  }

  async function requestOtp(session: SessionHandle) {
    const response = await app.request(`/v1/public/booking-sessions/${session.sessionId}/otp/request`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.token}` },
    });
    expect(response.status).toBe(200);
  }

  async function verifyOtp(session: SessionHandle, code: string) {
    const response = await app.request(`/v1/public/booking-sessions/${session.sessionId}/otp/verify`, {
      method: "POST",
      body: JSON.stringify({ code }),
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
    });
    return (await response.json()) as { status: string };
  }

  async function confirmBooking(session: SessionHandle, idempotencyKey: string) {
    const response = await app.request(`/v1/public/booking-sessions/${session.sessionId}/confirm`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.token}`, "Idempotency-Key": idempotencyKey },
    });
    return {
      status: response.status,
      body: (await response.json()) as {
        appointment_id: string;
        manage_token: string;
        ticket_number: number;
        price_snapshot_egp: number | null;
        error?: { details?: Array<{ field: string; reason: string }> };
      },
    };
  }

  async function joinWaitlist(session: SessionHandle, preferredDate: string) {
    const response = await app.request("/v1/public/waitlist", {
      method: "POST",
      body: JSON.stringify({ session_id: session.sessionId, preferred_date: preferredDate }),
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
    });
    return { status: response.status, body: (await response.json()) as { position: number } };
  }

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
      body: JSON.stringify({ display_name: "Booking Funnel Clinic", slug }),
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
  }

  async function updateProfile(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/profile`, {
      method: "PATCH",
      body: JSON.stringify({ display_name: "Booking Funnel Clinic", contact_phone: "01000000000" }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    expect(response.status).toBe(200);
  }

  async function createBranch(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/branches`, {
      method: "POST",
      body: JSON.stringify({ name: "Booking Branch", city: "Cairo", address_line: "1 Booking Street", phone: "01012345678" }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    const payload = (await response.json()) as { branch: { id: string } };
    expect(response.status).toBe(201);
    return payload.branch;
  }

  async function createDoctor(accessToken: string, clinicId: string) {
    const slug = `dr-book-${randomUUID().slice(0, 8)}`;
    const response = await app.request(`/v1/operator/clinics/${clinicId}/doctors`, {
      method: "POST",
      body: JSON.stringify({ slug, display_name: "Dr Book", primary_specialty_slug: "dentistry", specialty_slugs: ["dentistry"] }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    const payload = (await response.json()) as { doctor: { id: string; slug: string } };
    expect(response.status).toBe(201);
    return payload.doctor;
  }

  async function createService(accessToken: string, clinicId: string, name = "Booking Consultation", durationMinutes = 30, priceEgp = 350) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/services`, {
      method: "POST",
      body: JSON.stringify({ name, duration_minutes: durationMinutes, price_egp: priceEgp }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    const payload = (await response.json()) as { service: { id: string } };
    expect(response.status).toBe(201);
    return payload.service;
  }

  async function mapDoctorService(accessToken: string, clinicId: string, doctorId: string, serviceIdValue: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/doctors/${doctorId}/services`, {
      method: "PUT",
      body: JSON.stringify({ services: [{ service_id: serviceIdValue }] }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    expect(response.status).toBe(200);
  }

  async function replaceAvailability(accessToken: string, clinicId: string, doctorId: string, branchIdValue: string) {
    const rules = Array.from({ length: 7 }, (_, dayOfWeek) => ({
      branch_id: branchIdValue,
      day_of_week: dayOfWeek,
      start_time: "08:00",
      end_time: "20:00",
      slot_duration_minutes: 30,
    }));
    const response = await app.request(`/v1/operator/clinics/${clinicId}/doctors/${doctorId}/availability-rules`, {
      method: "PUT",
      body: JSON.stringify({ rules }),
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
});

function uniquePhone() {
  const numericSuffix = randomUUID().replace(/\D/g, "").padEnd(8, "0").slice(0, 8);
  return `+2012${numericSuffix}`;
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
