import { and, eq, isNull, sql } from "drizzle-orm";

import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import {
  appointmentHolds,
  appointmentManageTokens,
  appointmentStateEvents,
  appointments,
  bookingSessions,
  branches,
  doctorServices,
  doctors,
  patientAppointmentSlots,
  services,
  tenants,
  waitlistEntries,
} from "../db/schema.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";
import { resolveEntitlements } from "../billing/entitlements.js";
import { enqueue } from "../jobs/scheduler.js";
import { queues } from "../jobs/queues.js";
import { listedTenantIdBySlug } from "../public-discovery/service.js";
import { recordPatientMessage } from "../notifications/service.js";
import {
  type BookingPatientDraft,
  patientHasOverlap,
  resolveBookingPatient,
} from "../patients/service.js";
import { requestBookingOtp, verifyBookingOtp } from "./otp.js";
import { listDoctorSlots } from "./slots.js";
import { generateOpaqueToken, signSessionScopedToken, verifySessionScopedToken } from "./tokens.js";

const SESSION_TTL_MINUTES = 30;
const PENCIL_HOLD_MINUTES = 10;
const MANAGE_TOKEN_DAYS = 30;
export const ANTI_HOARDING_MAX_PER_DAY = 3;
const LEAD_TIME_MINUTES = 30;
const TERMINAL_SQL = sql`'CancelledByPatient', 'CancelledByClinic', 'NoShow', 'Rescheduled'`;

const PG_UNIQUE_VIOLATION = "23505";
const PG_EXCLUSION_VIOLATION = "23P01";

type SessionRow = typeof bookingSessions.$inferSelect;

export type CreateSessionInput = {
  clinicSlug: string;
  doctorId: string;
  branchId?: string | null;
  source?: string;
};

export async function createBookingSession(db: Db, env: Env, input: CreateSessionInput) {
  const tenantId = await listedTenantIdBySlug(db, input.clinicSlug);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MINUTES * 60_000);

  return runWithTenant(db, tenantId, async (tx) => {
    const doctorRows = await tx
      .select({ id: doctors.id, slug: doctors.slug, displayName: doctors.displayName })
      .from(doctors)
      .where(and(eq(doctors.id, input.doctorId), eq(doctors.status, "active")))
      .limit(1);
    const doctor = doctorRows[0];

    if (!doctor) {
      throw new ApiError(404, "not_found", "Doctor not found");
    }

    if (input.branchId) {
      await assertBranchInTenant(tx, input.branchId);
    }

    const inserted = await tx
      .insert(bookingSessions)
      .values({
        tenantId,
        doctorId: doctor.id,
        branchId: input.branchId ?? null,
        status: "active",
        expiresAt,
      })
      .returning({ id: bookingSessions.id });
    const sessionId = inserted[0]!.id;

    const tenant = await tenantById(tx, tenantId);

    return {
      sessionId,
      sessionToken: signSessionScopedToken(env.JWT_SECRET, { kind: "booking_session", sessionId, tenantId, expiresAt }),
      expiresAt,
      clinicSlug: input.clinicSlug,
      doctor: { id: doctor.id, slug: doctor.slug, displayName: doctor.displayName },
      packageKey: tenant.packageKey,
      nextStep: input.branchId ? "service" : "branch",
    };
  });
}

export async function getBookingSession(db: Db, env: Env, sessionId: string, token: string) {
  const { tenantId } = verifySession(env, sessionId, token);

  return runWithTenant(db, tenantId, async (tx) => {
    const session = await loadSession(tx, sessionId);
    const hold = await activeSessionHold(tx, sessionId);
    const tenant = await tenantById(tx, tenantId);

    return {
      sessionId: session.id,
      status: session.status,
      doctorId: session.doctorId,
      branchId: session.branchId,
      serviceId: session.serviceId,
      phoneE164: session.phoneE164,
      draft: session.draft,
      packageKey: tenant.packageKey,
      hold: hold ? { holdId: hold.id, startsAt: hold.startsAt, expiresAt: hold.expiresAt } : null,
      expiresAt: session.expiresAt,
    };
  });
}

export async function listSlots(
  db: Db,
  env: Env,
  sessionId: string,
  token: string,
  input: { day: string; serviceId: string; branchId?: string | null },
) {
  const { tenantId } = verifySession(env, sessionId, token);

  return runWithTenant(db, tenantId, async (tx) => {
    const session = await loadSession(tx, sessionId);
    const tenant = await tenantById(tx, tenantId);
    const branchId = input.branchId ?? session.branchId ?? null;

    // Slot block length + grid cadence = the chosen service's duration (the
    // service is picked before the time step), NOT availability_rules' slot value.
    const serviceDurationMinutes = await loadActiveServiceDuration(tx, input.serviceId);

    const slots = await listDoctorSlots(tx, {
      doctorId: session.doctorId,
      branchId,
      day: input.day,
      timezone: tenant.timezone,
      serviceDurationMinutes,
      leadTimeMinutes: tenant.leadTimeMinutes,
    });

    return {
      day: input.day,
      waitlistEligible: resolveEntitlements(tenant.packageKey).features.waitlist,
      slots: slots.map((slot) => ({
        branchId: slot.branchId,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
        timeLabel: slot.timeLabel,
        state: slot.state,
      })),
    };
  });
}

export async function createHold(
  db: Db,
  env: Env,
  sessionId: string,
  token: string,
  input: { serviceId: string; branchId: string; startsAt: string },
) {
  const { tenantId } = verifySession(env, sessionId, token);
  const startsAt = parseInstant(input.startsAt);

  return runWithTenant(db, tenantId, async (tx) => {
    const session = await loadSession(tx, sessionId);
    const tenant = await tenantById(tx, tenantId);

    await assertBranchInTenant(tx, input.branchId);

    // The slot block length is the chosen SERVICE's duration; the requested start
    // must sit on the service-duration grid within the doctor's working hours
    // (+ lead time). availability_rules.slot_duration_minutes is NOT used here.
    const serviceDurationMinutes = await loadActiveServiceDuration(tx, input.serviceId);
    const endsAt = new Date(startsAt.getTime() + serviceDurationMinutes * 60_000);

    if (
      !(await slotIsBookable(tx, {
        doctorId: session.doctorId,
        branchId: input.branchId,
        startsAt,
        serviceDurationMinutes,
        timezone: tenant.timezone,
        leadTimeMinutes: tenant.leadTimeMinutes,
      }))
    ) {
      throw new ApiError(422, "validation_error", "That time is not bookable", [{ field: "starts_at", reason: "unavailable" }]);
    }

    // 1) Release expired holds whose time RANGE overlaps this one, so a stale
    //    unreleased hold cannot trip the exclusion constraint before the sweeper
    //    runs (range, not exact-start, because services have different durations).
    await tx.execute(sql`
      UPDATE appointment_holds
      SET released_at = now()
      WHERE doctor_id = ${session.doctorId}::uuid
        AND branch_id = ${input.branchId}::uuid
        AND released_at IS NULL
        AND expires_at <= now()
        AND tstzrange(starts_at, ends_at) && tstzrange(${startsAt.toISOString()}::timestamptz, ${endsAt.toISOString()}::timestamptz)
    `);

    // 2) A confirmed (active) appointment overlapping this range always wins.
    if (await appointmentRangeConflict(tx, session.doctorId, input.branchId, startsAt, endsAt)) {
      throw new ApiError(409, "conflict", "That time was just taken", [{ field: "starts_at", reason: "slot_taken" }]);
    }

    // 3) Release this session's previous active hold (the patient moved slots).
    await tx
      .update(appointmentHolds)
      .set({ releasedAt: new Date() })
      .where(and(eq(appointmentHolds.bookingSessionId, sessionId), isNull(appointmentHolds.releasedAt)));

    const expiresAt = new Date(Date.now() + PENCIL_HOLD_MINUTES * 60_000);

    let holdId: string;
    try {
      const inserted = await tx
        .insert(appointmentHolds)
        .values({
          tenantId,
          doctorId: session.doctorId,
          branchId: input.branchId,
          serviceId: input.serviceId,
          bookingSessionId: sessionId,
          holdType: "patient_pencil",
          startsAt,
          endsAt,
          expiresAt,
        })
        .returning({ id: appointmentHolds.id });
      holdId = inserted[0]!.id;
    } catch (error) {
      if (isSlotConflict(error)) {
        // 4) Another active hold overlaps this range (ex_appointment_holds_active_range).
        throw new ApiError(409, "conflict", "That time was just taken", [{ field: "starts_at", reason: "slot_held" }]);
      }
      throw error;
    }

    await tx
      .update(bookingSessions)
      .set({ branchId: input.branchId, serviceId: input.serviceId, updatedAt: new Date() })
      .where(eq(bookingSessions.id, sessionId));

    await enqueue(queues.holdsReleaseExpired, { tenantId, holdId }, { startAfterSeconds: PENCIL_HOLD_MINUTES * 60 });

    return { holdId, expiresAt, startsAt, endsAt };
  });
}

export async function releaseHold(db: Db, env: Env, sessionId: string, token: string, holdId: string) {
  const { tenantId } = verifySession(env, sessionId, token);

  await runWithTenant(db, tenantId, async (tx) => {
    await tx
      .update(appointmentHolds)
      .set({ releasedAt: new Date() })
      .where(and(eq(appointmentHolds.id, holdId), eq(appointmentHolds.bookingSessionId, sessionId), isNull(appointmentHolds.releasedAt)));
  });
}

export async function patchPatient(db: Db, env: Env, sessionId: string, token: string, draft: BookingPatientDraft & { consent: boolean }) {
  const { tenantId } = verifySession(env, sessionId, token);

  if (!draft.consent) {
    throw new ApiError(422, "validation_error", "Service consent is required", [{ field: "consent", reason: "required" }]);
  }

  if (draft.whoFor === "dependent" && !draft.dependent?.name) {
    throw new ApiError(422, "validation_error", "Dependent name is required", [{ field: "dependent.name", reason: "required" }]);
  }

  return runWithTenant(db, tenantId, async (tx) => {
    await loadSession(tx, sessionId);
    await tx
      .update(bookingSessions)
      .set({
        phoneE164: draft.phoneE164,
        draft: serializeDraft(draft),
        updatedAt: new Date(),
      })
      .where(eq(bookingSessions.id, sessionId));

    // Flow 3 builds the guest path; a logged-in patient session (Flow 4) is what
    // would set otpRequired=false. For now every funnel verifies OTP.
    return { otpRequired: true };
  });
}

export async function requestSessionOtp(db: Db, env: Env, sessionId: string, token: string) {
  const { tenantId } = verifySession(env, sessionId, token);

  const session = await runWithTenant(db, tenantId, async (tx) => loadSession(tx, sessionId));

  if (!session.phoneE164) {
    throw new ApiError(422, "validation_error", "Add your phone number first", [{ field: "phone", reason: "required" }]);
  }

  // Slice 3: requestBookingOtp generates the real per-message code and delivers it
  // through the provider synchronously (platform/auth-scoped, never billed, never
  // persisted). It deliberately does NOT create a notification_messages/queue row —
  // that would force the clinic tenant and persist the plaintext code. otp_challenges
  // is the audit trail.
  const challenge = await requestBookingOtp(db, env, session.phoneE164);

  await runWithTenant(db, tenantId, async (tx) => {
    await tx
      .update(bookingSessions)
      .set({ otpChallengeId: challenge.challengeId, status: "otp_pending", updatedAt: new Date() })
      .where(eq(bookingSessions.id, sessionId));
  });

  return challenge;
}

export async function verifySessionOtp(db: Db, env: Env, sessionId: string, token: string, code: string) {
  const { tenantId } = verifySession(env, sessionId, token);

  const session = await runWithTenant(db, tenantId, async (tx) => loadSession(tx, sessionId));

  if (!session.otpChallengeId || !session.phoneE164) {
    throw new ApiError(409, "conflict", "Request a verification code first");
  }

  await verifyBookingOtp(db, env, session.otpChallengeId, code, session.phoneE164);

  await runWithTenant(db, tenantId, async (tx) => {
    await tx.update(bookingSessions).set({ status: "awaiting_confirm", updatedAt: new Date() }).where(eq(bookingSessions.id, sessionId));
  });

  return { status: "awaiting_confirm" as const };
}

export type BookingConfirmation = {
  appointmentId: string;
  manageToken: string;
  ticketNumber: number;
  startsAt: Date;
  endsAt: Date;
  priceSnapshotEgp: number | null;
  currency: "EGP";
  packageKey: string;
  whatsappAutomation: boolean;
  clinic: { slug: string; displayName: string };
  doctor: { displayName: string; slug: string };
  service: { name: string; durationMinutes: number };
  branch: { name: string; city: string; addressLine: string };
};

export async function confirmBooking(
  db: Db,
  env: Env,
  sessionId: string,
  token: string,
  idempotencyKey: string,
): Promise<BookingConfirmation> {
  const { tenantId } = verifySession(env, sessionId, token);

  return runWithTenant(db, tenantId, async (tx) => {
    const cached = await beginIdempotency(tx, tenantId, idempotencyKey, sessionId);
    if (cached) {
      return cached;
    }

    const session = await loadSession(tx, sessionId);
    const tenant = await tenantById(tx, tenantId);
    const entitlements = resolveEntitlements(tenant.packageKey);

    if (session.status !== "awaiting_confirm") {
      throw new ApiError(409, "conflict", "Verify your number before confirming");
    }

    const hold = await activeSessionHold(tx, sessionId);
    if (!hold) {
      throw new ApiError(409, "conflict", "Your held time expired. Please pick a new time.", [{ field: "hold", reason: "expired" }]);
    }
    if (!session.serviceId || !hold.branchId) {
      throw new ApiError(409, "conflict", "Booking is missing a service or branch");
    }

    const draft = parseDraft(session.draft);
    if (!draft) {
      throw new ApiError(409, "conflict", "Add your details before confirming");
    }

    const patient = await resolveBookingPatient(tx, tenantId, { ...draft, phoneE164: session.phoneE164 ?? draft.phoneE164 }, "booking_funnel");

    // Per-person, cross-clinic no-overlap.
    if (await patientHasOverlap(tx, patient.patientId, hold.startsAt, hold.endsAt)) {
      throw new ApiError(422, "validation_error", "You already have an appointment at this time.", [{ field: "slot", reason: "person_overlap" }]);
    }

    // Anti-hoarding: at most N active bookings per account-holder per clinic per day.
    if (await activeBookingCountForDay(tx, patient.guardianUserId, hold.startsAt, tenant.timezone) >= ANTI_HOARDING_MAX_PER_DAY) {
      throw new ApiError(422, "validation_error", "You've reached the booking limit for this clinic today.", [
        { field: "booking", reason: "booking_cap_exceeded" },
      ]);
    }

    const priceSnapshotEgp = await resolvePriceEgp(tx, session.doctorId, session.serviceId);
    const ticketNumber = await nextTicketNumber(tx, hold.branchId, hold.startsAt, tenant.timezone);

    let appointmentId: string;
    try {
      const inserted = await tx
        .insert(appointments)
        .values({
          tenantId,
          branchId: hold.branchId,
          doctorId: session.doctorId,
          serviceId: session.serviceId,
          patientId: patient.patientId,
          guardianUserId: patient.guardianUserId,
          source: "patient_online",
          state: "Confirmed",
          startsAt: hold.startsAt,
          endsAt: hold.endsAt,
          ticketNumber,
          priceSnapshotEgp,
          noteToDoctor: draft.noteToDoctor ?? null,
        })
        .returning({ id: appointments.id });
      appointmentId = inserted[0]!.id;
    } catch (error) {
      if (isSlotConflict(error)) {
        throw new ApiError(409, "conflict", "That time was just taken", [{ field: "starts_at", reason: "slot_taken" }]);
      }
      throw error;
    }

    await tx.insert(appointmentStateEvents).values({
      tenantId,
      appointmentId,
      fromState: null,
      toState: "Confirmed",
      reason: "patient_online_booking",
    });

    await tx.insert(patientAppointmentSlots).values({
      appointmentId,
      patientId: patient.patientId,
      startsAt: hold.startsAt,
      endsAt: hold.endsAt,
      status: "active",
    });

    // Consume the pencil hold.
    await tx.update(appointmentHolds).set({ releasedAt: new Date() }).where(eq(appointmentHolds.id, hold.id));

    const manageToken = generateOpaqueToken(env.JWT_SECRET);
    await tx.insert(appointmentManageTokens).values({
      tenantId,
      appointmentId,
      tokenHash: manageToken.hash,
      expiresAt: new Date(hold.endsAt.getTime() + MANAGE_TOKEN_DAYS * 24 * 60 * 60_000),
    });

    const confirmationMessage = await recordPatientMessage(tx, {
      tenantId,
      appointmentId,
      patientId: patient.patientId,
      recipientPhone: patient.recipientPhone,
      templateKey: "booking_confirmation",
      category: "service",
      automationEnabled: entitlements.features.whatsappAutomation,
      payload: { manageToken: manageToken.raw, ticketNumber },
    });

    await enqueue(queues.notificationsWhatsapp, { tenantId, messageId: confirmationMessage.id });

    await tx.update(bookingSessions).set({ status: "confirmed", updatedAt: new Date() }).where(eq(bookingSessions.id, sessionId));

    const names = await bookingDisplayNames(tx, { doctorId: session.doctorId, serviceId: session.serviceId, branchId: hold.branchId });

    const result = {
      appointmentId,
      manageToken: manageToken.raw,
      ticketNumber,
      startsAt: hold.startsAt,
      endsAt: hold.endsAt,
      priceSnapshotEgp,
      currency: "EGP" as const,
      packageKey: entitlements.packageKey,
      whatsappAutomation: entitlements.features.whatsappAutomation,
      clinic: { slug: tenant.slug, displayName: tenant.displayName },
      doctor: names.doctor,
      service: names.service,
      branch: names.branch,
    };

    await finishIdempotency(tx, idempotencyKey, result);
    return result;
  });
}

export type JoinWaitlistInput = {
  preferredDate: string;
};

export async function joinWaitlist(db: Db, env: Env, sessionId: string, token: string, input: JoinWaitlistInput) {
  const { tenantId } = verifySession(env, sessionId, token);

  return runWithTenant(db, tenantId, async (tx) => {
    const session = await loadSession(tx, sessionId);
    const tenant = await tenantById(tx, tenantId);
    const entitlements = resolveEntitlements(tenant.packageKey);

    if (!entitlements.features.waitlist) {
      throw new ApiError(402, "package_required", "The waiting list is available on Pro and above.", [
        { field: "waitlist", reason: "package_required:pro" },
      ]);
    }

    if (session.status !== "awaiting_confirm") {
      throw new ApiError(409, "conflict", "Verify your number before joining the waiting list");
    }

    const draft = parseDraft(session.draft);
    if (!draft) {
      throw new ApiError(409, "conflict", "Add your details before joining the waiting list");
    }

    const patient = await resolveBookingPatient(tx, tenantId, { ...draft, phoneE164: session.phoneE164 ?? draft.phoneE164 }, "waitlist_join");

    try {
      const inserted = await tx
        .insert(waitlistEntries)
        .values({
          tenantId,
          doctorId: session.doctorId,
          serviceId: session.serviceId,
          patientId: patient.patientId,
          guardianUserId: patient.guardianUserId,
          preferredDate: input.preferredDate,
          status: "active",
        })
        .returning({ id: waitlistEntries.id });
      const entryId = inserted[0]!.id;

      const position = await waitlistPosition(tx, session.doctorId, input.preferredDate, entryId);
      await tx.update(bookingSessions).set({ status: "confirmed", updatedAt: new Date() }).where(eq(bookingSessions.id, sessionId));

      return { waitlistEntryId: entryId, position, preferredDate: input.preferredDate };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ApiError(409, "conflict", "You're already on the waiting list for this day", [{ field: "waitlist", reason: "already_joined" }]);
      }
      throw error;
    }
  });
}

/* ----------------------------- session helpers ----------------------------- */

function verifySession(env: Env, sessionId: string, token: string) {
  const claims = verifySessionScopedToken(env.JWT_SECRET, token, "booking_session");

  if (claims.sessionId !== sessionId) {
    throw new ApiError(401, "unauthenticated", "Invalid booking session token");
  }

  return { tenantId: claims.tenantId };
}

async function loadSession(tx: DbTransaction, sessionId: string): Promise<SessionRow> {
  const rows = await tx.select().from(bookingSessions).where(eq(bookingSessions.id, sessionId)).limit(1);
  const session = rows[0];

  if (!session) {
    throw new ApiError(404, "not_found", "Booking session not found");
  }

  if (session.status === "expired" || session.expiresAt <= new Date()) {
    throw new ApiError(409, "conflict", "This booking session expired. Please start again.", [{ field: "session", reason: "expired" }]);
  }

  return session;
}

async function activeSessionHold(tx: DbTransaction, sessionId: string) {
  const rows = await tx
    .select()
    .from(appointmentHolds)
    .where(
      and(
        eq(appointmentHolds.bookingSessionId, sessionId),
        isNull(appointmentHolds.releasedAt),
        sql`${appointmentHolds.expiresAt} > now()`,
      ),
    )
    .limit(1);

  return rows[0] ?? null;
}

async function tenantById(tx: DbTransaction, tenantId: string) {
  const rows = await tx
    .select({ slug: tenants.slug, displayName: tenants.displayName, timezone: tenants.timezone, packageKey: tenants.packageKey, leadTimeMinutes: tenants.leadTimeMinutes })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  const tenant = rows[0];

  if (!tenant) {
    throw new ApiError(404, "not_found", "Clinic not found");
  }

  return tenant;
}

async function assertBranchInTenant(tx: DbTransaction, branchId: string) {
  const rows = await tx.select({ id: branches.id }).from(branches).where(and(eq(branches.id, branchId), eq(branches.status, "active"))).limit(1);
  if (!rows[0]) {
    throw new ApiError(404, "not_found", "Branch not found");
  }
}

export async function loadActiveServiceDuration(tx: DbTransaction, serviceId: string): Promise<number> {
  const rows = await tx
    .select({ durationMinutes: services.durationMinutes })
    .from(services)
    .where(and(eq(services.id, serviceId), eq(services.status, "active")))
    .limit(1);
  const service = rows[0];
  if (!service) {
    throw new ApiError(404, "not_found", "Service not found");
  }
  return service.durationMinutes;
}

export async function appointmentRangeConflict(tx: DbTransaction, doctorId: string, branchId: string, startsAt: Date, endsAt: Date) {
  const result = await tx.execute(sql`
    SELECT 1 FROM appointments a
    WHERE a.doctor_id = ${doctorId}::uuid AND a.branch_id = ${branchId}::uuid
      AND a.state NOT IN (${TERMINAL_SQL})
      AND tstzrange(a.starts_at, a.ends_at) && tstzrange(${startsAt.toISOString()}::timestamptz, ${endsAt.toISOString()}::timestamptz)
    LIMIT 1
  `);
  return rowsOf(result).length > 0;
}

/**
 * A requested start is bookable when it sits on the SERVICE-duration grid within
 * a working window for that date and is at least the lead time away. The window
 * is the weekly rule's hours UNLESS the Flow 6 · S4 schedule overrides change the
 * date: a day_off / closure removes the date entirely, and a custom_hours
 * exception replaces the weekly window for that branch. The grid is anchored at
 * the window start and steps by the service duration —
 * availability_rules.slot_duration_minutes plays no part once a service is chosen.
 */
export async function slotIsBookable(
  tx: DbTransaction,
  input: { doctorId: string; branchId: string; startsAt: Date; serviceDurationMinutes: number; timezone: string; leadTimeMinutes?: number },
): Promise<boolean> {
  if (input.startsAt.getTime() < Date.now() + (input.leadTimeMinutes ?? LEAD_TIME_MINUTES) * 60_000) {
    return false;
  }

  const result = await tx.execute(sql`
    WITH local AS (
      SELECT (${input.startsAt.toISOString()}::timestamptz AT TIME ZONE ${input.timezone}) AS ts
    ),
    windows AS (
      SELECT e.start_time, e.end_time
      FROM availability_exceptions e, local l
      WHERE e.doctor_id = ${input.doctorId}::uuid
        AND e.branch_id = ${input.branchId}::uuid
        AND e.exception_date = l.ts::date
        AND e.kind = 'custom_hours'
        AND NOT EXISTS (
          SELECT 1 FROM closures c
          WHERE l.ts::date BETWEEN c.starts_on AND c.ends_on
            AND (c.branch_id IS NULL OR c.branch_id = e.branch_id)
        )
      UNION ALL
      SELECT r.start_time, r.end_time
      FROM availability_rules r, local l
      WHERE r.doctor_id = ${input.doctorId}::uuid
        AND r.branch_id = ${input.branchId}::uuid
        AND r.status = 'active'
        AND r.day_of_week = EXTRACT(DOW FROM l.ts)::int
        AND NOT EXISTS (
          SELECT 1 FROM availability_exceptions e2
          WHERE e2.doctor_id = r.doctor_id AND e2.branch_id = r.branch_id
            AND e2.exception_date = l.ts::date
            AND e2.kind IN ('day_off', 'custom_hours')
        )
        AND NOT EXISTS (
          SELECT 1 FROM closures c
          WHERE l.ts::date BETWEEN c.starts_on AND c.ends_on
            AND (c.branch_id IS NULL OR c.branch_id = r.branch_id)
        )
    )
    SELECT 1
    FROM windows w, local l
    WHERE l.ts::time >= w.start_time
      AND (l.ts::time + make_interval(mins => ${input.serviceDurationMinutes})) <= w.end_time
      AND mod((EXTRACT(EPOCH FROM (l.ts::time - w.start_time)) / 60)::int, ${input.serviceDurationMinutes}) = 0
    LIMIT 1
  `);

  return rowsOf(result).length > 0;
}

export async function activeBookingCountForDay(tx: DbTransaction, guardianUserId: string, startsAt: Date, timezone: string) {
  const result = await tx.execute(sql`
    SELECT count(*)::int AS n
    FROM appointments a
    WHERE a.guardian_user_id = ${guardianUserId}::uuid
      AND (a.starts_at AT TIME ZONE ${timezone})::date = (${startsAt.toISOString()}::timestamptz AT TIME ZONE ${timezone})::date
      AND a.state NOT IN (${TERMINAL_SQL})
  `);
  const row = rowsOf(result)[0] as { n: number } | undefined;
  return row ? Number(row.n) : 0;
}

export async function nextTicketNumber(tx: DbTransaction, branchId: string, startsAt: Date, timezone: string) {
  const result = await tx.execute(sql`
    SELECT COALESCE(MAX(a.ticket_number), 0) + 1 AS n
    FROM appointments a
    WHERE a.branch_id = ${branchId}::uuid
      AND (a.starts_at AT TIME ZONE ${timezone})::date = (${startsAt.toISOString()}::timestamptz AT TIME ZONE ${timezone})::date
      AND a.state NOT IN (${TERMINAL_SQL})
  `);
  const row = rowsOf(result)[0] as { n: number } | undefined;
  return row ? Number(row.n) : 1;
}

export async function resolvePriceEgp(tx: DbTransaction, doctorId: string, serviceId: string) {
  const overrideRows = await tx
    .select({ price: doctorServices.priceOverrideEgp })
    .from(doctorServices)
    .where(and(eq(doctorServices.doctorId, doctorId), eq(doctorServices.serviceId, serviceId)))
    .limit(1);

  if (overrideRows[0]?.price !== null && overrideRows[0]?.price !== undefined) {
    return overrideRows[0].price;
  }

  const serviceRows = await tx.select({ price: services.priceEgp }).from(services).where(eq(services.id, serviceId)).limit(1);
  return serviceRows[0]?.price ?? null;
}

async function bookingDisplayNames(tx: DbTransaction, input: { doctorId: string; serviceId: string; branchId: string }) {
  const [doctorRows, serviceRows, branchRows] = await Promise.all([
    tx.select({ displayName: doctors.displayName, slug: doctors.slug }).from(doctors).where(eq(doctors.id, input.doctorId)).limit(1),
    tx.select({ name: services.name, durationMinutes: services.durationMinutes }).from(services).where(eq(services.id, input.serviceId)).limit(1),
    tx.select({ name: branches.name, city: branches.city, addressLine: branches.addressLine }).from(branches).where(eq(branches.id, input.branchId)).limit(1),
  ]);

  return {
    doctor: { displayName: doctorRows[0]?.displayName ?? "", slug: doctorRows[0]?.slug ?? "" },
    service: { name: serviceRows[0]?.name ?? "", durationMinutes: serviceRows[0]?.durationMinutes ?? 0 },
    branch: { name: branchRows[0]?.name ?? "", city: branchRows[0]?.city ?? "", addressLine: branchRows[0]?.addressLine ?? "" },
  };
}

async function waitlistPosition(tx: DbTransaction, doctorId: string, preferredDate: string, entryId: string) {
  const result = await tx.execute(sql`
    SELECT count(*)::int AS n
    FROM waitlist_entries w
    WHERE w.doctor_id = ${doctorId}::uuid
      AND w.preferred_date = ${preferredDate}::date
      AND w.status = 'active'
      AND w.joined_at <= (SELECT joined_at FROM waitlist_entries WHERE id = ${entryId}::uuid)
  `);
  const row = rowsOf(result)[0] as { n: number } | undefined;
  return row ? Number(row.n) : 1;
}

/* ------------------------------- idempotency ------------------------------- */

async function beginIdempotency(tx: DbTransaction, tenantId: string, key: string, sessionId: string): Promise<BookingConfirmation | null> {
  const requestHash = `confirm:${sessionId}`;
  const expiresAt = new Date(Date.now() + 24 * 60 * 60_000);

  const result = await tx.execute(sql`
    INSERT INTO idempotency_keys (key, tenant_id, request_hash, expires_at)
    VALUES (${key}, ${tenantId}::uuid, ${requestHash}, ${expiresAt.toISOString()})
    ON CONFLICT (key) DO NOTHING
    RETURNING key
  `);

  if (rowsOf(result).length > 0) {
    return null; // fresh key, this request owns the work
  }

  const existing = await tx.execute(sql`
    SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE key = ${key} LIMIT 1
  `);
  const row = rowsOf(existing)[0] as { request_hash: string; response_status: number | null; response_body: unknown } | undefined;

  if (!row || row.request_hash !== requestHash) {
    throw new ApiError(409, "conflict", "Idempotency key was used for a different request");
  }

  if (row.response_status && row.response_body) {
    // response_body round-trips through JSONB, so its Date fields come back as ISO
    // strings. Revive them so the cached replay matches the fresh result shape (the
    // route calls .toISOString() on startsAt/endsAt).
    const cached = row.response_body as BookingConfirmation;
    return { ...cached, startsAt: new Date(cached.startsAt), endsAt: new Date(cached.endsAt) };
  }

  throw new ApiError(409, "conflict", "This booking is already being confirmed");
}

async function finishIdempotency(tx: DbTransaction, key: string, result: unknown) {
  await tx.execute(sql`
    UPDATE idempotency_keys
    SET response_status = 200, response_body = ${JSON.stringify(result)}::jsonb
    WHERE key = ${key}
  `);
}

/* --------------------------------- shared --------------------------------- */

function serializeDraft(draft: BookingPatientDraft & { noteToDoctor?: string | null }) {
  return {
    phoneE164: draft.phoneE164,
    accountHolderName: draft.accountHolderName,
    accountHolderDob: draft.accountHolderDob ?? null,
    accountHolderGender: draft.accountHolderGender ?? null,
    whoFor: draft.whoFor,
    dependent: draft.dependent ?? null,
    marketingOptIn: draft.marketingOptIn,
    noteToDoctor: draft.noteToDoctor ?? null,
  };
}

type StoredDraft = ReturnType<typeof serializeDraft>;

function parseDraft(value: unknown): (BookingPatientDraft & { noteToDoctor: string | null }) | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const draft = value as Partial<StoredDraft>;
  if (!draft.phoneE164 || !draft.accountHolderName || !draft.whoFor) {
    return null;
  }

  return {
    phoneE164: draft.phoneE164,
    accountHolderName: draft.accountHolderName,
    accountHolderDob: draft.accountHolderDob ?? null,
    accountHolderGender: draft.accountHolderGender ?? null,
    whoFor: draft.whoFor,
    dependent: draft.dependent ?? null,
    marketingOptIn: Boolean(draft.marketingOptIn),
    noteToDoctor: draft.noteToDoctor ?? null,
  };
}

function parseInstant(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ApiError(422, "validation_error", "Invalid time", [{ field: "starts_at", reason: "invalid" }]);
  }
  return date;
}

function rowsOf(result: unknown): unknown[] {
  return (result as { rows?: unknown[] }).rows ?? [];
}

function isUniqueViolation(error: unknown) {
  return pgErrorCode(error) === PG_UNIQUE_VIOLATION;
}

// A slot race surfaces as either a unique violation (legacy/identical key) or,
// now, an exclusion-constraint violation from the tstzrange overlap guard.
export function isSlotConflict(error: unknown) {
  const code = pgErrorCode(error);
  return code === PG_UNIQUE_VIOLATION || code === PG_EXCLUSION_VIOLATION;
}

function pgErrorCode(error: unknown, depth = 0): string | undefined {
  if (depth > 4 || typeof error !== "object" || error === null) {
    return undefined;
  }

  const record = error as Record<string, unknown>;
  if (typeof record.code === "string") {
    return record.code;
  }

  return pgErrorCode(record.cause, depth + 1);
}
