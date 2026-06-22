import { randomUUID } from "node:crypto";

import "dotenv/config";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { loadEnv, type Env } from "../src/config/env.js";
import { createDb, type Db } from "../src/db/client.js";
import { generateOpaqueToken } from "../src/booking/tokens.js";
import { offerNextForFreedSlot } from "../src/waitlist/offer.js";

const databaseUrl = process.env.DATABASE_URL;
const jwtSecret = process.env.JWT_SECRET;
const describeWithDb = databaseUrl && jwtSecret ? describe : describe.skip;

type SessionHandle = { sessionId: string; token: string };

describeWithDb("Flow 4 — manage, profile, waitlist, reviews, arrival", () => {
  let env: Env;
  let db: Db;
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let ownerToken = "";
  let tenantId = "";
  let doctorId = "";
  let branchId = "";
  let serviceId = "";
  const ownerPhone = uniquePhone();
  const clinicSlug = `mng-${randomUUID().slice(0, 8)}`;
  const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  const usedPhones: string[] = [ownerPhone];

  beforeAll(async () => {
    env = loadEnv();
    const database = createDb(env.DATABASE_URL, { runtimeRole: env.DATABASE_RUNTIME_ROLE });
    db = database.db;
    pool = database.pool;
    app = createApp({ db: database.db, env });

    ownerToken = await operatorToken(ownerPhone);
    tenantId = await createClinic(ownerToken, clinicSlug);
    await updateProfile(ownerToken, tenantId);
    branchId = (await createBranch(ownerToken, tenantId)).id;
    serviceId = (await createService(ownerToken, tenantId)).id;
    doctorId = (await createDoctor(ownerToken, tenantId)).id;
    await mapDoctorService(ownerToken, tenantId, doctorId, serviceId);
    await replaceAvailability(ownerToken, tenantId, doctorId, branchId);
    await saveSubscriptionPlan(ownerToken, tenantId, "pro");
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

  /* -------------------------------- Slice 1 -------------------------------- */

  it("patient login issues a patient session", async () => {
    const phone = trackPhone(uniquePhone());
    const request = await app.request("/v1/patient/auth/otp/request", {
      method: "POST",
      body: JSON.stringify({ phone }),
      headers: { "Content-Type": "application/json" },
    });
    expect(request.status).toBe(201);
    const challenge = (await request.json()) as { challenge_id: string };

    const verify = await app.request("/v1/patient/auth/otp/verify", {
      method: "POST",
      body: JSON.stringify({ challenge_id: challenge.challenge_id, code: env.OTP_DEV_CODE }),
      headers: { "Content-Type": "application/json" },
    });
    expect(verify.status).toBe(200);
    const session = (await verify.json()) as { access_token: string; user: { phone_e164: string } };
    expect(session.access_token).toEqual(expect.any(String));
    expect(session.user.phone_e164).toBe(phone);
  });

  /* -------------------------------- Slice 2 -------------------------------- */

  it("manage view shows the booking and cancel transitions it + writes a state event", async () => {
    const phone = trackPhone(uniquePhone());
    const booking = await bookAppointment(phone, 0);

    const view = await manageView(booking.manageToken);
    expect(view.status).toBe(200);
    expect(view.body.appointment_id).toBe(booking.appointmentId);
    expect(view.body.can_cancel).toBe(true);

    const cancel = await managePost(booking.manageToken, "cancel");
    expect(cancel.status).toBe(200);
    expect(cancel.body.state).toBe("CancelledByPatient");

    const event = await adminExec("select 1 from appointment_state_events where appointment_id = $1 and to_state = 'CancelledByPatient'", [booking.appointmentId]);
    expect(event.rowCount).toBe(1);
    const slot = await adminExec("select status from patient_appointment_slots where appointment_id = $1", [booking.appointmentId]);
    expect((slot.rows[0] as { status: string }).status).toBe("cancelled");
  });

  it("reschedule moves the appointment to a new slot and marks the old one Rescheduled", async () => {
    const phone = trackPhone(uniquePhone());
    const booking = await bookAppointment(phone, 1);

    const options = await app.request(`/v1/manage/${booking.manageToken}/reschedule-options?day=${day}`);
    expect(options.status).toBe(200);
    const optionsBody = (await options.json()) as { slots: Array<{ starts_at: string; state: string }> };
    const target = optionsBody.slots.find((slot) => slot.state === "free" && slot.starts_at !== booking.startsAt);
    expect(target).toBeDefined();

    const reschedule = await app.request(`/v1/manage/${booking.manageToken}/reschedule`, {
      method: "POST",
      body: JSON.stringify({ starts_at: target!.starts_at }),
      headers: { "Content-Type": "application/json" },
    });
    expect(reschedule.status).toBe(200);
    const newAppt = (await reschedule.json()) as { appointment_id: string };
    expect(newAppt.appointment_id).not.toBe(booking.appointmentId);

    const oldState = await adminExec("select state from appointments where id = $1", [booking.appointmentId]);
    expect((oldState.rows[0] as { state: string }).state).toBe("Rescheduled");
    // The same manage token now resolves to the new appointment.
    const view = await manageView(booking.manageToken);
    expect(view.body.appointment_id).toBe(newAppt.appointment_id);
  });

  it("blocks cancel inside the 120-minute cutoff", async () => {
    const phone = trackPhone(uniquePhone());
    const booking = await bookAppointment(phone, 2);
    await adminExec("update appointments set starts_at = now() + interval '30 minutes', ends_at = now() + interval '60 minutes' where id = $1", [booking.appointmentId]);

    const cancel = await managePost(booking.manageToken, "cancel");
    expect(cancel.status).toBe(422);
    expect(cancel.body.error?.details?.[0]).toMatchObject({ reason: "cutoff_passed" });

    // The cancel above is rejected, so this appointment would otherwise linger
    // Confirmed at now()+30min on the (single) clinic doctor. Retire it so its
    // active window can't collide with the noon-anchored check-in fixture under
    // ex_appointments_active_range when the suite runs ~11:00–12:00 Cairo.
    await adminExec("update appointments set state = 'CancelledByPatient' where id = $1", [booking.appointmentId]);
  });

  it("returns 404 for an unknown manage token", async () => {
    const view = await manageView(generateOpaqueToken(env.JWT_SECRET).raw);
    expect(view.status).toBe(404);
  });

  /* -------------------------------- Slice 3 -------------------------------- */

  it("patient profile aggregates the patient's own bookings + clinics", async () => {
    const phone = trackPhone(uniquePhone());
    await bookAppointment(phone, 3);
    const token = await patientToken(phone);

    const response = await app.request("/v1/patient/profile", { headers: { Authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      upcoming: Array<{ clinic_slug: string }>;
      clinics: Array<{ clinic_slug: string }>;
    };
    expect(body.clinics.some((c) => c.clinic_slug === clinicSlug)).toBe(true);
    expect(body.upcoming.length).toBeGreaterThanOrEqual(1);
  });

  it("privacy patch updates the clinic profile and erasure is blocked by a future booking then succeeds after cancel", async () => {
    const phone = trackPhone(uniquePhone());
    const booking = await bookAppointment(phone, 4);
    const token = await patientToken(phone);

    const privacy = await app.request("/v1/patient/privacy", {
      method: "PATCH",
      body: JSON.stringify({ tenant_id: tenantId, marketing_opt_in: true, reminders_enabled: false }),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    });
    expect(privacy.status).toBe(200);
    const profileRow = await adminExec("select marketing_opt_in, reminders_enabled from patient_clinic_profiles where tenant_id = $1 and patient_id in (select patient_id from patient_phones where phone_e164 = $2)", [tenantId, phone]);
    expect(profileRow.rows[0]).toMatchObject({ marketing_opt_in: true, reminders_enabled: false });

    // Future booking blocks erasure-all.
    const blocked = await erase(phone, token, { scope: "all" });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error?.details?.[0]).toMatchObject({ reason: "future_booking" });

    // Cancel, then erasure succeeds (anonymize-in-place).
    await managePost(booking.manageToken, "cancel");
    const erased = await erase(phone, token, { scope: "all" });
    expect(erased.status).toBe(200);
    const anon = await pool.query("select is_anonymized from patients where id in (select patient_id from patient_phones where phone_e164 = $1)", [phone]);
    expect((anon.rows[0] as { is_anonymized: boolean }).is_anonymized).toBe(true);
  });

  /* -------------------------------- Slice 5 -------------------------------- */

  it("review requires a seen visit, then allows exactly one, editable in-window", async () => {
    const phone = trackPhone(uniquePhone());
    const booking = await bookAppointment(phone, 5);

    const tooEarly = await review(booking.manageToken, { doctor_rating: 5 });
    expect(tooEarly.status).toBe(409);
    expect(tooEarly.body.error?.details?.[0]).toMatchObject({ reason: "not_seen" });

    // Flow 5 will set Seen via the operator queue; here we force it (test-only).
    await adminExec("update appointments set state = 'Seen' where id = $1", [booking.appointmentId]);

    const created = await review(booking.manageToken, { doctor_rating: 5, clinic_rating: 4, doctor_body: "Great doctor", clinic_body: "Nice place" });
    expect(created.status).toBe(201);
    const reviewId = created.body.review_id as string;

    const duplicate = await review(booking.manageToken, { doctor_rating: 3 });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error?.details?.[0]).toMatchObject({ reason: "already_reviewed" });

    // GET the review (powers the edit screen) — separate doctor/clinic comments.
    const fetched = await app.request(`/v1/manage/${booking.manageToken}/review`);
    expect(fetched.status).toBe(200);
    const fetchedBody = (await fetched.json()) as { review: { review_id: string; doctor_body: string; clinic_body: string; editable: boolean } | null };
    expect(fetchedBody.review).toMatchObject({ review_id: reviewId, doctor_body: "Great doctor", clinic_body: "Nice place", editable: true });

    const edit = await app.request(`/v1/manage/${booking.manageToken}/reviews/${reviewId}`, {
      method: "PATCH",
      body: JSON.stringify({ doctor_rating: 4, doctor_body: "Edited note" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(edit.status).toBe(200);
    const edited = await adminExec("select doctor_rating, doctor_body, body from reviews where id = $1", [reviewId]);
    expect((edited.rows[0] as { doctor_rating: number; doctor_body: string; body: string }).doctor_rating).toBe(4);
    expect((edited.rows[0] as { doctor_body: string }).doctor_body).toBe("Edited note");
    // The combined public `body` is recomputed from the split comments.
    expect((edited.rows[0] as { body: string }).body).toContain("Edited note");
  });

  /* -------------------------------- Slice 4 -------------------------------- */

  it("a waitlisted patient can claim a freed slot into a confirmed appointment", async () => {
    const phone = trackPhone(uniquePhone());
    // Join the waitlist for `day`.
    const session = await createSession(doctorId);
    await patchPatient(session, phone, "Waiter");
    await requestOtp(session);
    await verifyOtp(session);
    const join = await app.request("/v1/public/waitlist", {
      method: "POST",
      body: JSON.stringify({ session_id: session.sessionId, preferred_date: day }),
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
    });
    expect(join.status).toBe(201);

    // A slot frees → offer it (the worker calls this; tests invoke it directly).
    const probe = await createSession(doctorId);
    const free = await freeSlots(probe);
    const freed = free[free.length - 1]!;
    await offerNextForFreedSlot(db, env, {
      tenantId,
      doctorId,
      branchId,
      serviceId,
      startsAt: freed.starts_at,
      endsAt: new Date(new Date(freed.starts_at).getTime() + 30 * 60_000).toISOString(),
    });

    const tokenRow = await adminExec("select payload->>'offerToken' as token from notification_messages where template_key = 'waitlist_offer' order by created_at desc limit 1");
    const offerToken = (tokenRow.rows[0] as { token: string }).token;
    expect(offerToken).toEqual(expect.any(String));

    const offerView = await app.request(`/v1/waitlist-offers/${offerToken}`);
    expect(offerView.status).toBe(200);
    expect(((await offerView.json()) as { status: string }).status).toBe("pending");

    const claim = await app.request(`/v1/waitlist-offers/${offerToken}/claim`, { method: "POST" });
    expect(claim.status).toBe(201);
    const claimed = (await claim.json()) as { appointment_id: string; manage_token: string };
    expect(claimed.appointment_id).toEqual(expect.any(String));
    expect(claimed.manage_token).toEqual(expect.any(String));
  });

  /* -------------------------------- Slice 6 -------------------------------- */

  it("check-in marks Arrived only with a valid clinic QR token", async () => {
    const phone = trackPhone(uniquePhone());
    const booking = await bookAppointment(phone, 6);
    // Move the appointment to clinic-local NOON today so the arrival lookup
    // (which compares clinic-local dates, arrival/service.ts) finds it. Anchoring
    // to local noon — not now()+Nh — keeps the test deterministic when it runs
    // late in the UTC evening (now()+2h would otherwise cross Cairo midnight).
    await adminExec(
      `update appointments a
         set starts_at = (date_trunc('day', now() at time zone t.timezone) + interval '12 hours') at time zone t.timezone,
             ends_at   = (date_trunc('day', now() at time zone t.timezone) + interval '12 hours 30 minutes') at time zone t.timezone
       from tenants t
       where a.id = $1 and t.id = a.tenant_id`,
      [booking.appointmentId],
    );

    // The manage link can never check in: a non-QR (random) token is rejected.
    const noQr = await app.request(`/v1/arrival/${clinicSlug}/check-in`, {
      method: "POST",
      body: JSON.stringify({ arrival_token: generateOpaqueToken(env.JWT_SECRET).raw, phone }),
      headers: { "Content-Type": "application/json" },
    });
    expect(noQr.status).toBe(403);

    // Seed a real clinic-door QR token, then check in.
    const qr = generateOpaqueToken(env.JWT_SECRET);
    await adminExec("insert into arrival_tokens (tenant_id, branch_id, token_hash, status) values ($1, $2, $3, 'active')", [tenantId, branchId, qr.hash]);

    const checkIn = await app.request(`/v1/arrival/${clinicSlug}/check-in`, {
      method: "POST",
      body: JSON.stringify({ arrival_token: qr.raw, phone }),
      headers: { "Content-Type": "application/json" },
    });
    expect(checkIn.status).toBe(200);
    expect(((await checkIn.json()) as { state: string }).state).toBe("CheckedIn");
  });

  /* --------------------- Blocker follow-ups (profile/me) --------------------- */

  it("profile enriches visits (doctor slug, ticket) and mint-manage-link resolves to the booking", async () => {
    const phone = trackPhone(uniquePhone());
    const booking = await bookAppointment(phone, 0);
    const token = await patientToken(phone);

    const profile = await app.request("/v1/patient/profile", { headers: { Authorization: `Bearer ${token}` } });
    expect(profile.status).toBe(200);
    const body = (await profile.json()) as {
      upcoming: Array<{ appointment_id: string; doctor_slug: string | null; ticket_number: number | null }>;
      waitlists: unknown[];
    };
    const mine = body.upcoming.find((v) => v.appointment_id === booking.appointmentId);
    expect(mine).toBeDefined();
    expect(mine!.doctor_slug).toEqual(expect.any(String));
    expect(Array.isArray(body.waitlists)).toBe(true);

    // Mint an authenticated manage link by appointment id (no raw token in the profile).
    const mint = await app.request(`/v1/patient/appointments/${booking.appointmentId}/manage-link`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(mint.status).toBe(201);
    const minted = (await mint.json()) as { token: string };
    const view = await manageView(minted.token);
    expect(view.status).toBe(200);
    expect(view.body.appointment_id).toBe(booking.appointmentId);

    // A foreign / unowned appointment id leaks nothing → 404.
    const foreign = await app.request(`/v1/patient/appointments/${randomUUID()}/manage-link`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(foreign.status).toBe(404);
  });

  it("review status surfaces on the profile's past visits", async () => {
    const phone = trackPhone(uniquePhone());
    const booking = await bookAppointment(phone, 0);
    await adminExec("update appointments set state = 'Seen' where id = $1", [booking.appointmentId]);
    const created = await review(booking.manageToken, { doctor_rating: 5, doctor_body: "Thorough" });
    expect(created.status).toBe(201);

    const token = await patientToken(phone);
    const profile = await app.request("/v1/patient/profile", { headers: { Authorization: `Bearer ${token}` } });
    const body = (await profile.json()) as { past: Array<{ appointment_id: string; review: { doctor_rating: number; editable: boolean } | null }> };
    const seen = body.past.find((v) => v.appointment_id === booking.appointmentId);
    expect(seen?.review).toMatchObject({ doctor_rating: 5, editable: true });
  });

  it("changes the patient phone with double OTP (old + new)", async () => {
    const phoneA = trackPhone(uniquePhone());
    const phoneB = trackPhone(uniquePhone());
    const token = await patientToken(phoneA);

    const request = await app.request("/v1/patient/phone-change/request", {
      method: "POST",
      body: JSON.stringify({ new_phone: phoneB }),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    });
    expect(request.status).toBe(201);
    const ch = (await request.json()) as { old_challenge_id: string; new_challenge_id: string };

    const confirm = await app.request("/v1/patient/phone-change/confirm", {
      method: "POST",
      body: JSON.stringify({ old_challenge_id: ch.old_challenge_id, old_code: env.OTP_DEV_CODE, new_challenge_id: ch.new_challenge_id, new_code: env.OTP_DEV_CODE }),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    });
    expect(confirm.status).toBe(200);
    expect(((await confirm.json()) as { new_phone: string }).new_phone).toBe(phoneB);

    const moved = await pool.query("select 1 from user_phones where phone_e164 = $1 and is_primary = true", [phoneB]);
    expect(moved.rowCount).toBe(1);
  });

  it("leaves a waiting-list entry the patient owns", async () => {
    const phone = trackPhone(uniquePhone());
    const day2 = new Date(Date.now() + 4 * 86_400_000).toISOString().slice(0, 10);
    const session = await createSession(doctorId);
    await patchPatient(session, phone, "Leaver");
    await requestOtp(session);
    await verifyOtp(session);
    const join = await app.request("/v1/public/waitlist", {
      method: "POST",
      body: JSON.stringify({ session_id: session.sessionId, preferred_date: day2 }),
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
    });
    expect(join.status).toBe(201);

    const token = await patientToken(phone);
    const before = await app.request("/v1/patient/profile", { headers: { Authorization: `Bearer ${token}` } });
    const beforeBody = (await before.json()) as { waitlists: Array<{ waitlist_id: string }> };
    const entry = beforeBody.waitlists[0];
    expect(entry).toBeDefined();

    const leave = await app.request(`/v1/patient/waitlists/${entry!.waitlist_id}/leave`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(leave.status).toBe(200);

    const after = await app.request("/v1/patient/profile", { headers: { Authorization: `Bearer ${token}` } });
    const afterBody = (await after.json()) as { waitlists: Array<{ waitlist_id: string }> };
    expect(afterBody.waitlists.some((w) => w.waitlist_id === entry!.waitlist_id)).toBe(false);
  });

  /* ------------------------------- helpers ------------------------------- */

  function trackPhone(phone: string) {
    usedPhones.push(phone);
    return phone;
  }

  async function adminExec(text: string, params: unknown[] = []) {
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

  async function bookAppointment(phone: string, slotIndex: number) {
    const session = await createSession(doctorId);
    const slots = await freeSlots(session);
    const startsAt = slots[slotIndex]!.starts_at;
    await createHold(session, startsAt);
    await patchPatient(session, phone, "Patient");
    await requestOtp(session);
    await verifyOtp(session);
    const confirm = await app.request(`/v1/public/booking-sessions/${session.sessionId}/confirm`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.token}`, "Idempotency-Key": randomUUID() },
    });
    expect(confirm.status).toBe(201);
    const body = (await confirm.json()) as { appointment_id: string; manage_token: string; starts_at: string };
    return { appointmentId: body.appointment_id, manageToken: body.manage_token, startsAt: body.starts_at };
  }

  async function manageView(token: string) {
    const response = await app.request(`/v1/manage/${token}`);
    return { status: response.status, body: (await response.json()) as { appointment_id: string; state: string; can_cancel: boolean; error?: ErrDetails } };
  }

  async function managePost(token: string, action: "cancel") {
    const response = await app.request(`/v1/manage/${token}/${action}`, { method: "POST" });
    return { status: response.status, body: (await response.json()) as { state: string; error?: ErrDetails } };
  }

  async function review(token: string, payload: Record<string, unknown>) {
    const response = await app.request(`/v1/manage/${token}/reviews`, {
      method: "POST",
      body: JSON.stringify(payload),
      headers: { "Content-Type": "application/json" },
    });
    return { status: response.status, body: (await response.json()) as { review_id?: string; error?: ErrDetails } };
  }

  async function erase(phone: string, token: string, payload: { scope: "all" | "clinic"; tenant_id?: string }) {
    const challenge = await app.request("/v1/patient/auth/otp/request", {
      method: "POST",
      body: JSON.stringify({ phone }),
      headers: { "Content-Type": "application/json" },
    });
    const { challenge_id } = (await challenge.json()) as { challenge_id: string };
    const response = await app.request("/v1/patient/erasure-requests", {
      method: "POST",
      body: JSON.stringify({ ...payload, challenge_id, code: env.OTP_DEV_CODE }),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    });
    return { status: response.status, body: (await response.json()) as { error?: ErrDetails } };
  }

  async function patientToken(phone: string) {
    const request = await app.request("/v1/patient/auth/otp/request", {
      method: "POST",
      body: JSON.stringify({ phone }),
      headers: { "Content-Type": "application/json" },
    });
    const challenge = (await request.json()) as { challenge_id: string };
    const verify = await app.request("/v1/patient/auth/otp/verify", {
      method: "POST",
      body: JSON.stringify({ challenge_id: challenge.challenge_id, code: env.OTP_DEV_CODE }),
      headers: { "Content-Type": "application/json" },
    });
    return ((await verify.json()) as { access_token: string }).access_token;
  }

  async function createSession(doctorIdValue: string): Promise<SessionHandle> {
    const response = await app.request("/v1/public/booking-sessions", {
      method: "POST",
      body: JSON.stringify({ clinic_slug: clinicSlug, doctor_id: doctorIdValue }),
      headers: { "Content-Type": "application/json" },
    });
    const body = (await response.json()) as { session_id: string; session_token: string };
    return { sessionId: body.session_id, token: body.session_token };
  }

  async function freeSlots(session: SessionHandle) {
    const response = await app.request(
      `/v1/public/booking-sessions/${session.sessionId}/slots?day=${day}&service_id=${serviceId}&branch_id=${branchId}`,
      { headers: { Authorization: `Bearer ${session.token}` } },
    );
    const body = (await response.json()) as { slots: Array<{ starts_at: string; state: string }> };
    return body.slots.filter((slot) => slot.state === "free");
  }

  async function createHold(session: SessionHandle, startsAt: string) {
    await app.request(`/v1/public/booking-sessions/${session.sessionId}/holds`, {
      method: "POST",
      body: JSON.stringify({ service_id: serviceId, branch_id: branchId, starts_at: startsAt }),
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
    });
  }

  async function patchPatient(session: SessionHandle, phone: string, name: string) {
    await app.request(`/v1/public/booking-sessions/${session.sessionId}/patient`, {
      method: "PATCH",
      body: JSON.stringify({ phone, name, dob: "1990-01-01", who_for: "me", consent: true, marketing_opt_in: false }),
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
    });
  }

  async function requestOtp(session: SessionHandle) {
    await app.request(`/v1/public/booking-sessions/${session.sessionId}/otp/request`, {
      method: "POST",
      headers: { Authorization: `Bearer ${session.token}` },
    });
  }

  async function verifyOtp(session: SessionHandle) {
    await app.request(`/v1/public/booking-sessions/${session.sessionId}/otp/verify`, {
      method: "POST",
      body: JSON.stringify({ code: env.OTP_DEV_CODE }),
      headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
    });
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
    return ((await sessionResponse.json()) as { access_token: string }).access_token;
  }

  async function createClinic(accessToken: string, slug: string) {
    const response = await app.request("/v1/operator/clinics", {
      method: "POST",
      body: JSON.stringify({ display_name: "Manage Clinic", slug }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    return ((await response.json()) as { clinic: { tenant_id: string } }).clinic.tenant_id;
  }

  async function saveSubscriptionPlan(accessToken: string, clinicId: string, packageKey: string) {
    await app.request(`/v1/operator/clinics/${clinicId}/subscription-selection`, {
      method: "PUT",
      body: JSON.stringify({ package_key: packageKey, card_on_file: true }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
  }

  async function updateProfile(accessToken: string, clinicId: string) {
    await app.request(`/v1/operator/clinics/${clinicId}/profile`, {
      method: "PATCH",
      body: JSON.stringify({ display_name: "Manage Clinic", contact_phone: "01000000000" }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
  }

  async function createBranch(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/branches`, {
      method: "POST",
      body: JSON.stringify({ name: "Manage Branch", city: "Cairo", address_line: "1 Manage Street", phone: "01012345678" }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    return ((await response.json()) as { branch: { id: string } }).branch;
  }

  async function createDoctor(accessToken: string, clinicId: string) {
    const slug = `dr-mng-${randomUUID().slice(0, 8)}`;
    const response = await app.request(`/v1/operator/clinics/${clinicId}/doctors`, {
      method: "POST",
      body: JSON.stringify({ slug, display_name: "Dr Manage", primary_specialty_slug: "dentistry", specialty_slugs: ["dentistry"] }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    return ((await response.json()) as { doctor: { id: string } }).doctor;
  }

  async function createService(accessToken: string, clinicId: string) {
    const response = await app.request(`/v1/operator/clinics/${clinicId}/services`, {
      method: "POST",
      body: JSON.stringify({ name: "Manage Consultation", duration_minutes: 30, price_egp: 350 }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
    return ((await response.json()) as { service: { id: string } }).service;
  }

  async function mapDoctorService(accessToken: string, clinicId: string, doctorIdValue: string, serviceIdValue: string) {
    await app.request(`/v1/operator/clinics/${clinicId}/doctors/${doctorIdValue}/services`, {
      method: "PUT",
      body: JSON.stringify({ services: [{ service_id: serviceIdValue }] }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
  }

  async function replaceAvailability(accessToken: string, clinicId: string, doctorIdValue: string, branchIdValue: string) {
    const rules = Array.from({ length: 7 }, (_, dayOfWeek) => ({
      branch_id: branchIdValue,
      day_of_week: dayOfWeek,
      start_time: "08:00",
      end_time: "20:00",
      slot_duration_minutes: 30,
    }));
    await app.request(`/v1/operator/clinics/${clinicId}/doctors/${doctorIdValue}/availability-rules`, {
      method: "PUT",
      body: JSON.stringify({ rules }),
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    });
  }

  async function completeOnboarding(accessToken: string, clinicId: string) {
    await app.request(`/v1/operator/clinics/${clinicId}/onboarding:complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  }
});

type ErrDetails = { details?: Array<{ field: string; reason: string }> };

function uniquePhone() {
  const numericSuffix = randomUUID().replace(/\D/g, "").padEnd(8, "0").slice(0, 8);
  return `+2013${numericSuffix}`;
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
