import { and, eq, isNull, sql } from "drizzle-orm";

import { loadAppointment, transitionAppointment, type AppointmentRow } from "../appointments/state.js";
import { writeAuditLog } from "../audit/service.js";
import { hasPermission, requirePermission } from "../auth/permissions.js";
import { resolveEntitlements } from "../billing/entitlements.js";
import {
  ANTI_HOARDING_MAX_PER_DAY,
  activeBookingCountForDay,
  appointmentRangeConflict,
  isSlotConflict,
  loadActiveServiceDuration,
  nextTicketNumber,
  resolvePriceEgp,
  slotIsBookable,
} from "../booking/service.js";
import { listDoctorSlots } from "../booking/slots.js";
import { generateOpaqueToken } from "../booking/tokens.js";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import {
  appointmentHolds,
  appointmentManageTokens,
  appointmentStateEvents,
  appointments,
  branches,
  doctors,
  patientAppointmentSlots,
  tenants,
} from "../db/schema.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { getRequestContext } from "../http/middleware/request-context.js";
import { ApiError } from "../http/errors.js";
import { queues } from "../jobs/queues.js";
import { enqueue } from "../jobs/scheduler.js";
import { recordPatientMessage } from "../notifications/service.js";
import { patientHasOverlap, resolveManualBookingPatient, type ManualBookingPatientInput } from "../patients/service.js";

/**
 * Flow 6 · S1 — operator Bookings calendar (OPR-07).
 *
 * A read of the clinic's bookings across the horizon (day / week), with a
 * find-by-name-or-phone search that BYPASSES the date window so the front desk
 * jumps straight to a patient. RBAC: `appointment.view` (doctors are scoped to
 * their OWN bookings). The callable phone column is gated by `patient.view_phone`
 * — null for roles that lack it. The booking detail + patient-touch actions
 * (check-in / cancel / reschedule / reassign) are S2 (same module).
 */

const PERM_VIEW = "appointment.view";
const PERM_VIEW_PHONE = "patient.view_phone";
const MAX_ROWS = 500;

// Frontend BookingState ← canonical appointment.state.
export type BookingState = "confirmed" | "awaiting_confirm" | "checked_in" | "in_consultation" | "seen" | "no_show" | "cancelled";

export function toBookingState(state: string): BookingState {
  switch (state) {
    case "AwaitingConfirm":
      return "awaiting_confirm";
    case "CheckedIn":
      return "checked_in";
    case "InConsultation":
      return "in_consultation";
    case "Seen":
      return "seen";
    case "NoShow":
      return "no_show";
    case "CancelledByPatient":
    case "CancelledByClinic":
    case "Rescheduled":
      return "cancelled";
    case "Confirmed":
    case "Reminded":
    default:
      return "confirmed";
  }
}

// Canonical appointment.state set for a frontend BookingState filter.
function statesForFilter(status: string): string[] | null {
  switch (status) {
    case "confirmed":
      return ["Confirmed", "Reminded"];
    case "awaiting_confirm":
      return ["AwaitingConfirm"];
    case "checked_in":
      return ["CheckedIn"];
    case "in_consultation":
      return ["InConsultation"];
    case "seen":
      return ["Seen"];
    case "no_show":
      return ["NoShow"];
    case "cancelled":
      return ["CancelledByPatient", "CancelledByClinic", "Rescheduled"];
    default:
      return null;
  }
}

// Frontend Source ← appointment.source.
export function toBookingSource(source: string): "online" | "phone" | "walkin" {
  switch (source) {
    case "walk_in":
      return "walkin";
    case "operator_manual":
      return "phone";
    case "patient_online":
    default:
      return "online";
  }
}

export type BookingDto = {
  id: string;
  ref: string;
  patient_id: string;
  patient_name: string;
  phone: string | null;
  doctor_id: string;
  doctor_name: string;
  service_id: string;
  service_name: string;
  price_egp: number | null;
  date: string;
  time: string;
  starts_at: string;
  ends_at: string;
  state: BookingState;
  source: "online" | "phone" | "walkin";
  note_to_doctor: string | null;
  dependent: boolean;
  reminders_off: boolean;
};

type BookingRow = {
  id: string;
  ticket_number: number | null;
  patient_id: string;
  patient_name: string;
  phone: string | null;
  doctor_id: string;
  doctor_name: string;
  service_id: string;
  service_name: string;
  price_snapshot_egp: number | null;
  local_date: string;
  local_time: string;
  starts_at: string;
  ends_at: string;
  state: string;
  source: string;
  note_to_doctor: string | null;
  dependent: boolean;
  reminders_enabled: boolean;
};

export function mapBookingRow(row: BookingRow, canSeePhone: boolean): BookingDto {
  return {
    id: row.id,
    ref: row.ticket_number != null ? String(row.ticket_number) : row.id.slice(0, 8),
    patient_id: row.patient_id,
    patient_name: row.patient_name,
    phone: canSeePhone ? row.phone : null,
    doctor_id: row.doctor_id,
    doctor_name: row.doctor_name,
    service_id: row.service_id,
    service_name: row.service_name,
    price_egp: row.price_snapshot_egp,
    date: row.local_date,
    time: row.local_time,
    starts_at: new Date(row.starts_at).toISOString(),
    ends_at: new Date(row.ends_at).toISOString(),
    state: toBookingState(row.state),
    source: toBookingSource(row.source),
    note_to_doctor: row.note_to_doctor,
    dependent: row.dependent,
    reminders_off: !row.reminders_enabled,
  };
}

// The select list + joins shared by the calendar and the detail read. The
// timezone is woven into the local_date/local_time projection columns.
export function bookingSelect(timezone: string) {
  return sql`
    SELECT
      a.id,
      a.ticket_number,
      a.patient_id,
      a.doctor_id,
      a.service_id,
      a.state,
      a.source,
      a.starts_at,
      a.ends_at,
      a.price_snapshot_egp,
      a.note_to_doctor,
      p.display_name AS patient_name,
      d.display_name AS doctor_name,
      s.name AS service_name,
      pp.phone_e164 AS phone,
      COALESCE(pcp.reminders_enabled, true) AS reminders_enabled,
      EXISTS (SELECT 1 FROM dependents dep WHERE dep.patient_id = a.patient_id) AS dependent,
      (a.starts_at AT TIME ZONE ${timezone})::date::text AS local_date,
      to_char(a.starts_at AT TIME ZONE ${timezone}, 'HH24:MI') AS local_time
    FROM appointments a
    JOIN patients p ON p.id = a.patient_id
    JOIN doctors d ON d.id = a.doctor_id
    JOIN services s ON s.id = a.service_id
    LEFT JOIN LATERAL (
      SELECT phone_e164 FROM patient_phones WHERE patient_id = a.patient_id ORDER BY is_primary DESC LIMIT 1
    ) pp ON true
    LEFT JOIN patient_clinic_profiles pcp ON pcp.patient_id = a.patient_id AND pcp.tenant_id = a.tenant_id
  `;
}

export type BookingFilters = {
  from?: string | undefined;
  to?: string | undefined;
  doctorId?: string | undefined;
  status?: string | undefined;
  search?: string | undefined;
};

export async function listBookings(db: Db, userId: string, clinicId: string, filters: BookingFilters): Promise<{ bookings: BookingDto[]; can_see_phone: boolean }> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_VIEW);

  return runWithTenant(db, clinicId, async (tx) => {
    const timezone = await tenantTimezone(tx, clinicId);
    const canSeePhone = await hasPermission(tx, roleKey, PERM_VIEW_PHONE);

    // A doctor only ever sees her own bookings — the catalog "own" scope.
    let doctorId = filters.doctorId ?? null;
    if (roleKey === "doctor") {
      doctorId = await ownDoctorId(tx, clinicId, userId);
      if (!doctorId) {
        return { bookings: [], can_see_phone: canSeePhone };
      }
    }

    const search = filters.search?.trim() ?? "";
    const searchActive = search.length > 0;

    const doctorFilter = doctorId ? sql`AND a.doctor_id = ${doctorId}::uuid` : sql``;

    let scopeFilter;
    if (searchActive) {
      // Find-by-name-or-phone across the WHOLE horizon (bypasses the date window).
      const namePattern = `%${search}%`;
      const phoneDigits = search.replace(/\D/g, "");
      const phoneClause =
        phoneDigits.length >= 3
          ? sql`OR regexp_replace(COALESCE(pp.phone_e164, ''), '\D', '', 'g') LIKE ${`%${phoneDigits}%`}`
          : sql``;
      scopeFilter = sql`AND (p.display_name ILIKE ${namePattern} ${phoneClause})`;
    } else {
      const from = filters.from ?? null;
      const to = filters.to ?? from;
      if (!from || !to) {
        throw new ApiError(422, "validation_error", "A date window (from/to) or a search term is required", [{ field: "from", reason: "required" }]);
      }
      scopeFilter = sql`AND (a.starts_at AT TIME ZONE ${timezone})::date BETWEEN ${from}::date AND ${to}::date`;
    }

    const statusList = filters.status ? statesForFilter(filters.status) : null;
    const statusFilter = statusList ? sql`AND a.state IN (${sql.join(statusList.map((s) => sql`${s}`), sql`, `)})` : sql``;

    const result = await tx.execute(sql`
      ${bookingSelect(timezone)}
      WHERE a.tenant_id = ${clinicId}::uuid
        ${doctorFilter}
        ${scopeFilter}
        ${statusFilter}
      ORDER BY a.starts_at ASC
      LIMIT ${MAX_ROWS}
    `);

    const rows = (result as unknown as { rows: BookingRow[] }).rows ?? [];
    return { bookings: rows.map((row) => mapBookingRow(row, canSeePhone)), can_see_phone: canSeePhone };
  });
}

// --------------------------------------------------------------- helpers

export async function tenantTimezone(tx: DbTransaction, tenantId: string): Promise<string> {
  const rows = await tx.select({ timezone: tenants.timezone }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  const tenant = rows[0];
  if (!tenant) {
    throw new ApiError(404, "not_found", "Clinic not found");
  }
  return tenant.timezone;
}

export async function ownDoctorId(tx: DbTransaction, tenantId: string, userId: string): Promise<string | null> {
  const rows = await tx
    .select({ id: doctors.id })
    .from(doctors)
    .where(sql`${doctors.tenantId} = ${tenantId}::uuid AND ${doctors.userId} = ${userId}::uuid AND ${doctors.status} = 'active'`)
    .limit(1);
  return rows[0]?.id ?? null;
}

/* ============================================================
   Flow 6 · S2 — booking detail (OPR-08) + the four patient-touch
   actions (check-in, cancel, reschedule, reassign) + the slots
   reader the reschedule view needs.

   Patient-touch rule: cancel/reschedule/reassign each fire EXACTLY
   ONE notification-ledger row (category patient_touch) and record
   the category + the cost-preview decision + an audit row. Staff
   BYPASS the patient cutoff for single-item changes (cutoffs bind
   patients, not staff). Doctors never cancel/reschedule/reassign —
   they don't hold the permission (403). Check-in is silent (A).
   ============================================================ */

const PERM_CHECK_IN = "queue.manage"; // OPR-08 check-in = the front-desk queue power (owner/manager/reception)
const PERM_CANCEL = "appointment.cancel";
const PERM_RESCHEDULE = "appointment.reschedule";
const PERM_REASSIGN = "appointment.reassign";
const PERM_CREATE = "appointment.create"; // S3 manual booking — owner/manager/reception (doctors never book)
const PERM_HOLD = "hold.create_release"; // S3 operator hold — owner/manager/reception/doctor
const OPERATOR_HOLD_MINUTES = 15; // CONSTANTS §3 operator_hold_min
const MANAGE_TOKEN_DAYS = 30;
const ACTIVE_STATES = ["Confirmed", "Reminded", "CheckedIn"];
const CHECK_IN_FROM = ["Confirmed", "Reminded", "AwaitingConfirm"];

export type PatientTouchResult = { messaged: boolean; credit_cost: number; automation_enabled: boolean };

function currentRequestId() {
  return getRequestContext()?.requestId ?? "system";
}

export async function getBookingDetail(db: Db, userId: string, clinicId: string, bookingId: string): Promise<BookingDto> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_VIEW);

  return runWithTenant(db, clinicId, async (tx) => {
    const timezone = await tenantTimezone(tx, clinicId);
    const canSeePhone = await hasPermission(tx, roleKey, PERM_VIEW_PHONE);
    await assertBookingVisible(tx, clinicId, bookingId, roleKey, userId);

    const result = await tx.execute(sql`${bookingSelect(timezone)} WHERE a.tenant_id = ${clinicId}::uuid AND a.id = ${bookingId}::uuid LIMIT 1`);
    const row = (result as unknown as { rows: BookingRow[] }).rows[0];
    if (!row) {
      throw new ApiError(404, "not_found", "Booking not found");
    }
    return mapBookingRow(row, canSeePhone);
  });
}

export async function checkInBooking(db: Db, userId: string, clinicId: string, bookingId: string): Promise<{ booking: BookingDto }> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_CHECK_IN);

  await runWithTenant(db, clinicId, async (tx) => {
    const appointment = await loadAppointment(tx, bookingId);
    if (appointment.state === "CheckedIn" || appointment.state === "InConsultation" || appointment.state === "Seen") {
      return; // idempotent — already arrived/past arrival
    }
    await transitionAppointment(tx, {
      appointmentId: bookingId,
      tenantId: clinicId,
      fromStates: CHECK_IN_FROM,
      toState: "CheckedIn",
      reason: "operator_check_in",
      actorUserId: userId,
    });
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "booking.check_in",
      targetType: "appointment",
      targetId: bookingId,
      requestId: currentRequestId(),
      metadata: { category: "A_silent" },
    });
  });
  void roleKey;
  return { booking: await getBookingDetail(db, userId, clinicId, bookingId) };
}

export async function cancelBooking(db: Db, userId: string, clinicId: string, bookingId: string): Promise<{ booking: BookingDto; patient_touch: PatientTouchResult }> {
  await requirePermission(db, userId, clinicId, PERM_CANCEL);

  const touch = await runWithTenant(db, clinicId, async (tx) => {
    const appointment = await loadAppointment(tx, bookingId);
    // No cutoff guard — staff single-item changes bypass the patient cutoff.
    await transitionAppointment(tx, {
      appointmentId: bookingId,
      tenantId: clinicId,
      fromStates: ACTIVE_STATES,
      toState: "CancelledByClinic",
      reason: "operator_cancel",
      actorUserId: userId,
    });
    const result = await patientTouchNotify(tx, clinicId, appointment, "appointment_cancelled_clinic");
    await auditPatientTouch(tx, clinicId, userId, bookingId, "booking.cancel", result);
    await enqueueWaitlistOffer(clinicId, appointment);
    return result;
  });

  return { booking: await getBookingDetail(db, userId, clinicId, bookingId), patient_touch: touch };
}

/**
 * Cancel ONE active appointment inside an existing tenant-scoped transaction —
 * the shared primitive for the Flow 6 S4 BULK schedule-change paths (a doctor
 * day-off / clinic closure executed over booked dates). Reuses the same machinery
 * as the single S2 cancel: transition → CancelledByClinic, an optional ONE
 * patient-touch message (the caller decides per the bulk cost popup: [cancel via
 * system] messages, [manual] / opted-out patients do not), an audit row, and a
 * waitlist offer. Skips silently if the appointment is no longer cancellable.
 */
export async function cancelAppointmentInTx(
  tx: DbTransaction,
  clinicId: string,
  userId: string,
  appointmentId: string,
  opts: { notify: boolean; reason: string; auditAction?: string; auditMetadata?: Record<string, unknown> },
): Promise<{ cancelled: boolean; touch: PatientTouchResult | null }> {
  const appointment = await loadAppointment(tx, appointmentId);
  if (!ACTIVE_STATES.includes(appointment.state)) {
    return { cancelled: false, touch: null };
  }
  await transitionAppointment(tx, {
    appointmentId,
    tenantId: clinicId,
    fromStates: ACTIVE_STATES,
    toState: "CancelledByClinic",
    reason: opts.reason,
    actorUserId: userId,
  });
  const touch = opts.notify ? await patientTouchNotify(tx, clinicId, appointment, "appointment_cancelled_clinic") : null;
  await writeAuditLog(tx, {
    tenantId: clinicId,
    actorUserId: userId,
    action: opts.auditAction ?? "booking.cancel",
    targetType: "appointment",
    targetId: appointmentId,
    requestId: currentRequestId(),
    metadata: {
      category: "B_patient_touch",
      bulk: true,
      reason: opts.reason,
      costPreview: { messaged: touch?.messaged ?? false, creditCost: touch?.credit_cost ?? 0 },
      ...(opts.auditMetadata ?? {}),
    },
  });
  await enqueueWaitlistOffer(clinicId, appointment);
  return { cancelled: true, touch };
}

export async function rescheduleBooking(
  db: Db,
  userId: string,
  clinicId: string,
  bookingId: string,
  startsAtIso: string,
): Promise<{ booking: BookingDto; patient_touch: PatientTouchResult }> {
  await requirePermission(db, userId, clinicId, PERM_RESCHEDULE);

  const startsAt = new Date(startsAtIso);
  if (Number.isNaN(startsAt.getTime())) {
    throw new ApiError(422, "validation_error", "Invalid time", [{ field: "starts_at", reason: "invalid" }]);
  }

  const outcome = await runWithTenant(db, clinicId, async (tx) => {
    const timezone = await tenantTimezone(tx, clinicId);
    const appointment = await loadAppointment(tx, bookingId);
    const serviceDurationMinutes = await loadActiveServiceDuration(tx, appointment.serviceId);
    const endsAt = new Date(startsAt.getTime() + serviceDurationMinutes * 60_000);

    if (!(await slotIsBookable(tx, { doctorId: appointment.doctorId, branchId: appointment.branchId, startsAt, serviceDurationMinutes, timezone }))) {
      throw new ApiError(422, "validation_error", "That time is not bookable", [{ field: "starts_at", reason: "unavailable" }]);
    }

    // Free the old slot (drops it from the active EXCLUDE guard), then insert the
    // new booking — mirrors the patient self-reschedule, minus the cutoff guard.
    await transitionAppointment(tx, {
      appointmentId: bookingId,
      tenantId: clinicId,
      fromStates: ACTIVE_STATES,
      toState: "Rescheduled",
      reason: "operator_reschedule",
      actorUserId: userId,
    });

    if (await appointmentRangeConflict(tx, appointment.doctorId, appointment.branchId, startsAt, endsAt)) {
      throw new ApiError(409, "conflict", "That time was just taken", [{ field: "starts_at", reason: "slot_taken" }]);
    }

    const ticketNumber = await nextTicketNumber(tx, appointment.branchId, startsAt, timezone);
    const priceSnapshotEgp = await resolvePriceEgp(tx, appointment.doctorId, appointment.serviceId);

    let newId: string;
    try {
      const inserted = await tx
        .insert(appointments)
        .values({
          tenantId: clinicId,
          branchId: appointment.branchId,
          doctorId: appointment.doctorId,
          serviceId: appointment.serviceId,
          patientId: appointment.patientId,
          guardianUserId: appointment.guardianUserId,
          source: appointment.source,
          state: "Confirmed",
          startsAt,
          endsAt,
          ticketNumber,
          priceSnapshotEgp,
          noteToDoctor: appointment.noteToDoctor,
        })
        .returning({ id: appointments.id });
      newId = inserted[0]!.id;
    } catch (error) {
      if (isSlotConflict(error)) {
        throw new ApiError(409, "conflict", "That time was just taken", [{ field: "starts_at", reason: "slot_taken" }]);
      }
      throw error;
    }

    await tx.insert(appointmentStateEvents).values({
      tenantId: clinicId,
      appointmentId: newId,
      fromState: null,
      toState: "Confirmed",
      actorUserId: userId,
      reason: "operator_reschedule_target",
      metadata: { rescheduledFrom: bookingId },
    });
    await tx.insert(patientAppointmentSlots).values({ appointmentId: newId, patientId: appointment.patientId, startsAt, endsAt, status: "active" });
    // Re-point the patient's manage token to the new appointment + extend its life.
    await tx
      .update(appointmentManageTokens)
      .set({ appointmentId: newId, expiresAt: new Date(endsAt.getTime() + 30 * 24 * 60 * 60_000) })
      .where(eq(appointmentManageTokens.appointmentId, bookingId));

    const result = await patientTouchNotify(tx, clinicId, { ...appointment, id: newId, startsAt, endsAt }, "appointment_rescheduled");
    await auditPatientTouch(tx, clinicId, userId, newId, "booking.reschedule", { ...result, fromBookingId: bookingId });
    await enqueueWaitlistOffer(clinicId, appointment);
    return { newId, touch: result };
  });

  return { booking: await getBookingDetail(db, userId, clinicId, outcome.newId), patient_touch: outcome.touch };
}

export async function reassignBooking(
  db: Db,
  userId: string,
  clinicId: string,
  bookingId: string,
  newDoctorId: string,
): Promise<{ booking: BookingDto; patient_touch: PatientTouchResult }> {
  await requirePermission(db, userId, clinicId, PERM_REASSIGN);

  const touch = await runWithTenant(db, clinicId, async (tx) => {
    const appointment = await loadAppointment(tx, bookingId);
    if (!ACTIVE_STATES.includes(appointment.state)) {
      throw new ApiError(409, "conflict", `Cannot reassign a ${appointment.state} booking.`, [{ field: "state", reason: "invalid_transition" }]);
    }
    if (newDoctorId === appointment.doctorId) {
      throw new ApiError(422, "validation_error", "Pick a different doctor", [{ field: "doctor_id", reason: "unchanged" }]);
    }
    const target = await loadActiveDoctor(tx, newDoctorId);

    // The new doctor must be free for the same time block. The EXCLUDE constraint
    // is the final guard; this pre-check returns a clean 409.
    if (await appointmentRangeConflict(tx, newDoctorId, appointment.branchId, appointment.startsAt, appointment.endsAt)) {
      throw new ApiError(409, "conflict", "That doctor is already booked at this time", [{ field: "doctor_id", reason: "slot_taken" }]);
    }

    try {
      await tx.update(appointments).set({ doctorId: newDoctorId, updatedAt: new Date() }).where(eq(appointments.id, bookingId));
    } catch (error) {
      if (isSlotConflict(error)) {
        throw new ApiError(409, "conflict", "That doctor is already booked at this time", [{ field: "doctor_id", reason: "slot_taken" }]);
      }
      throw error;
    }

    // Reassign keeps the same state — record it as a same-state event for the audit trail.
    await tx.insert(appointmentStateEvents).values({
      tenantId: clinicId,
      appointmentId: bookingId,
      fromState: appointment.state,
      toState: appointment.state,
      actorUserId: userId,
      reason: "operator_reassign",
      metadata: { fromDoctorId: appointment.doctorId, toDoctorId: newDoctorId },
    });

    const result = await patientTouchNotify(tx, clinicId, appointment, "appointment_reassigned");
    await auditPatientTouch(tx, clinicId, userId, bookingId, "booking.reassign", { ...result, fromDoctorId: appointment.doctorId, toDoctorId: newDoctorId });
    void target;
    return result;
  });

  return { booking: await getBookingDetail(db, userId, clinicId, bookingId), patient_touch: touch };
}

export type OperatorSlot = { branch_id: string; starts_at: string; ends_at: string; time_label: string; state: "free" | "taken" | "held" };

export async function getDoctorSlots(
  db: Db,
  userId: string,
  clinicId: string,
  doctorId: string,
  input: { day: string; serviceId?: string | undefined; serviceDurationMinutes?: number | undefined },
): Promise<{ day: string; slots: OperatorSlot[] }> {
  await requirePermission(db, userId, clinicId, PERM_RESCHEDULE);

  return runWithTenant(db, clinicId, async (tx) => {
    const timezone = await tenantTimezone(tx, clinicId);
    const duration = input.serviceId ? await loadActiveServiceDuration(tx, input.serviceId) : input.serviceDurationMinutes;
    if (!duration) {
      throw new ApiError(422, "validation_error", "A service (for slot length) is required", [{ field: "service_id", reason: "required" }]);
    }
    const slots = await listDoctorSlots(tx, { doctorId, day: input.day, timezone, serviceDurationMinutes: duration });
    return {
      day: input.day,
      slots: slots.map((slot) => ({
        branch_id: slot.branchId,
        starts_at: slot.startsAt.toISOString(),
        ends_at: slot.endsAt.toISOString(),
        time_label: slot.timeLabel,
        state: slot.state,
      })),
    };
  });
}

/* --------------------------------- helpers --------------------------------- */

async function assertBookingVisible(tx: DbTransaction, clinicId: string, bookingId: string, roleKey: string, userId: string) {
  if (roleKey !== "doctor") {
    return;
  }
  const own = await ownDoctorId(tx, clinicId, userId);
  const appointment = await loadAppointment(tx, bookingId);
  if (!own || appointment.doctorId !== own) {
    // A doctor never sees a peer's booking — it appears not to exist.
    throw new ApiError(404, "not_found", "Booking not found");
  }
}

async function loadActiveDoctor(tx: DbTransaction, doctorId: string) {
  const rows = await tx.select({ id: doctors.id, status: doctors.status }).from(doctors).where(eq(doctors.id, doctorId)).limit(1);
  const doctor = rows[0];
  if (!doctor || doctor.status !== "active") {
    throw new ApiError(404, "not_found", "Doctor not found");
  }
  return doctor;
}

async function patientTouchNotify(tx: DbTransaction, tenantId: string, appointment: AppointmentRow, templateKey: string): Promise<PatientTouchResult> {
  const entRows = await tx.select({ packageKey: tenants.packageKey }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  const entitlements = resolveEntitlements(entRows[0]?.packageKey ?? "free");
  const automationEnabled = entitlements.features.whatsappAutomation;

  const phoneRows = await tx.execute(sql`SELECT phone_e164 FROM patient_phones WHERE patient_id = ${appointment.patientId}::uuid ORDER BY is_primary DESC LIMIT 1`);
  const phone = (phoneRows as unknown as { rows: Array<{ phone_e164: string }> }).rows[0]?.phone_e164;
  if (!phone) {
    return { messaged: false, credit_cost: 0, automation_enabled: automationEnabled };
  }

  const message = await recordPatientMessage(tx, {
    tenantId,
    appointmentId: appointment.id,
    patientId: appointment.patientId,
    recipientPhone: phone,
    templateKey,
    category: "patient_touch",
    automationEnabled,
    payload: { appointmentId: appointment.id },
  });
  if (message.status === "queued") {
    await enqueue(queues.notificationsWhatsapp, { tenantId, messageId: message.id });
  }
  return { messaged: message.status === "queued", credit_cost: message.status === "queued" ? 1 : 0, automation_enabled: automationEnabled };
}

async function auditPatientTouch(
  tx: DbTransaction,
  tenantId: string,
  userId: string,
  appointmentId: string,
  action: string,
  result: PatientTouchResult & Record<string, unknown>,
) {
  await writeAuditLog(tx, {
    tenantId,
    actorUserId: userId,
    action,
    targetType: "appointment",
    targetId: appointmentId,
    requestId: currentRequestId(),
    metadata: { category: "B_patient_touch", costPreview: { messaged: result.messaged, creditCost: result.credit_cost }, ...result },
  });
}

async function enqueueWaitlistOffer(tenantId: string, appointment: AppointmentRow) {
  await enqueue(queues.waitlistOfferNext, {
    tenantId,
    doctorId: appointment.doctorId,
    branchId: appointment.branchId,
    serviceId: appointment.serviceId,
    startsAt: appointment.startsAt.toISOString(),
    endsAt: appointment.endsAt.toISOString(),
  });
}

/* ============================================================
   Flow 6 · S3 — manual booking (OPR-07B) + operator holds.

   Manual booking is the operator mirror of the patient funnel,
   taken on the phone: appointment.create (doctors never book →
   403). Same confirm-time invariants as self-booking — slot must
   be bookable, per-person no-overlap, anti-hoarding cap, and a
   confirmed slot is NEVER displaced (the EXCLUDE constraint is the
   final guard). A new number stays UNVERIFIED (no OTP — the
   patient isn't here); a confirmation message is sent only to a
   VERIFIED number (§0 noise law).

   Operator holds park a free slot for 15 min during phone work
   (hold.create_release — owner/manager/reception/doctor). A patient
   pencil-hold always wins (CONSTANTS §8: pencil > operator), and a
   second operator sees "already held". Holds auto-release via the
   shared holds.release-expired job.
   ============================================================ */

export type ManualBookingInput = {
  doctorId: string;
  branchId: string;
  serviceId: string;
  startsAt: string;
  phone: string;
  patient: ManualBookingPatientInput;
  noteToDoctor?: string | null;
  holdId?: string | null;
};

export async function createManualBooking(
  db: Db,
  env: Env,
  userId: string,
  clinicId: string,
  input: ManualBookingInput,
): Promise<{ booking: BookingDto; patient_touch: PatientTouchResult }> {
  await requirePermission(db, userId, clinicId, PERM_CREATE);

  const startsAt = new Date(input.startsAt);
  if (Number.isNaN(startsAt.getTime())) {
    throw new ApiError(422, "validation_error", "Invalid time", [{ field: "starts_at", reason: "invalid" }]);
  }

  const outcome = await runWithTenant(db, clinicId, async (tx) => {
    const timezone = await tenantTimezone(tx, clinicId);
    await assertActiveDoctor(tx, input.doctorId);
    await assertBranchInTenant(tx, input.branchId);
    const serviceDurationMinutes = await loadActiveServiceDuration(tx, input.serviceId);
    const endsAt = new Date(startsAt.getTime() + serviceDurationMinutes * 60_000);

    if (!(await slotIsBookable(tx, { doctorId: input.doctorId, branchId: input.branchId, startsAt, serviceDurationMinutes, timezone }))) {
      throw new ApiError(422, "validation_error", "That time is not bookable", [{ field: "starts_at", reason: "unavailable" }]);
    }

    const patient = await resolveManualBookingPatient(tx, clinicId, input.phone, input.patient, "operator_manual");

    // Per-person, cross-clinic no-overlap (one person can't be in two places).
    if (await patientHasOverlap(tx, patient.patientId, startsAt, endsAt)) {
      throw new ApiError(422, "validation_error", "This patient already has an appointment at this time.", [{ field: "slot", reason: "person_overlap" }]);
    }

    // Anti-hoarding: at most N active bookings per account-holder per clinic per day.
    if (patient.guardianUserId && (await activeBookingCountForDay(tx, patient.guardianUserId, startsAt, timezone)) >= ANTI_HOARDING_MAX_PER_DAY) {
      throw new ApiError(422, "validation_error", "This patient has reached the booking limit for this clinic today.", [{ field: "booking", reason: "booking_cap_exceeded" }]);
    }

    // A confirmed appointment overlapping this range always wins — never displaced.
    if (await appointmentRangeConflict(tx, input.doctorId, input.branchId, startsAt, endsAt)) {
      throw new ApiError(409, "conflict", "That time was just taken", [{ field: "starts_at", reason: "slot_taken" }]);
    }

    const ticketNumber = await nextTicketNumber(tx, input.branchId, startsAt, timezone);
    const priceSnapshotEgp = await resolvePriceEgp(tx, input.doctorId, input.serviceId);

    let appointmentId: string;
    try {
      const inserted = await tx
        .insert(appointments)
        .values({
          tenantId: clinicId,
          branchId: input.branchId,
          doctorId: input.doctorId,
          serviceId: input.serviceId,
          patientId: patient.patientId,
          guardianUserId: patient.guardianUserId,
          source: "operator_manual",
          state: "Confirmed",
          startsAt,
          endsAt,
          ticketNumber,
          priceSnapshotEgp,
          noteToDoctor: input.noteToDoctor ?? null,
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
      tenantId: clinicId,
      appointmentId,
      fromState: null,
      toState: "Confirmed",
      actorUserId: userId,
      reason: "operator_manual_booking",
      metadata: { source: "operator_manual" },
    });
    await tx.insert(patientAppointmentSlots).values({ appointmentId, patientId: patient.patientId, startsAt, endsAt, status: "active" });

    const manageToken = generateOpaqueToken(env.JWT_SECRET);
    await tx.insert(appointmentManageTokens).values({
      tenantId: clinicId,
      appointmentId,
      tokenHash: manageToken.hash,
      expiresAt: new Date(endsAt.getTime() + MANAGE_TOKEN_DAYS * 24 * 60 * 60_000),
    });

    // Consume a parked operator hold (the slot was held during the call).
    if (input.holdId) {
      await tx
        .update(appointmentHolds)
        .set({ releasedAt: new Date() })
        .where(and(eq(appointmentHolds.id, input.holdId), eq(appointmentHolds.holdType, "operator"), isNull(appointmentHolds.releasedAt)));
    }

    // Confirmation goes only to a VERIFIED number; a brand-new manual number is
    // unverified (no OTP now), so nothing messages it — §0 noise law.
    const entRows = await tx.select({ packageKey: tenants.packageKey }).from(tenants).where(eq(tenants.id, clinicId)).limit(1);
    const automationEnabled = resolveEntitlements(entRows[0]?.packageKey ?? "free").features.whatsappAutomation;
    let touch: PatientTouchResult = { messaged: false, credit_cost: 0, automation_enabled: automationEnabled };
    if (patient.phoneVerified) {
      const message = await recordPatientMessage(tx, {
        tenantId: clinicId,
        appointmentId,
        patientId: patient.patientId,
        recipientPhone: patient.recipientPhone,
        templateKey: "booking_confirmation",
        category: "service",
        automationEnabled,
        payload: { manageToken: manageToken.raw, ticketNumber },
      });
      if (message.status === "queued") {
        await enqueue(queues.notificationsWhatsapp, { tenantId: clinicId, messageId: message.id });
      }
      touch = { messaged: message.status === "queued", credit_cost: message.status === "queued" ? 1 : 0, automation_enabled: automationEnabled };
    }

    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "booking.manual_create",
      targetType: "appointment",
      targetId: appointmentId,
      requestId: currentRequestId(),
      metadata: {
        category: touch.messaged ? "B_patient_touch" : "A_silent",
        source: "operator_manual",
        patientVerified: patient.phoneVerified,
        costPreview: { messaged: touch.messaged, creditCost: touch.credit_cost },
      },
    });

    return { appointmentId, touch };
  });

  return { booking: await getBookingDetail(db, userId, clinicId, outcome.appointmentId), patient_touch: outcome.touch };
}

export type OperatorHoldDto = {
  id: string;
  doctor_id: string;
  branch_id: string;
  service_id: string | null;
  starts_at: string;
  ends_at: string;
  expires_at: string;
  hold_type: "operator";
};

export type CreateOperatorHoldInput = { doctorId: string; branchId: string; serviceId: string; startsAt: string };

export async function createOperatorHold(db: Db, userId: string, clinicId: string, input: CreateOperatorHoldInput): Promise<{ hold: OperatorHoldDto }> {
  await requirePermission(db, userId, clinicId, PERM_HOLD);

  const startsAt = new Date(input.startsAt);
  if (Number.isNaN(startsAt.getTime())) {
    throw new ApiError(422, "validation_error", "Invalid time", [{ field: "starts_at", reason: "invalid" }]);
  }

  const hold = await runWithTenant(db, clinicId, async (tx) => {
    const timezone = await tenantTimezone(tx, clinicId);
    await assertActiveDoctor(tx, input.doctorId);
    await assertBranchInTenant(tx, input.branchId);
    const serviceDurationMinutes = await loadActiveServiceDuration(tx, input.serviceId);
    const endsAt = new Date(startsAt.getTime() + serviceDurationMinutes * 60_000);

    if (!(await slotIsBookable(tx, { doctorId: input.doctorId, branchId: input.branchId, startsAt, serviceDurationMinutes, timezone }))) {
      throw new ApiError(422, "validation_error", "That time is not bookable", [{ field: "starts_at", reason: "unavailable" }]);
    }

    // Sweep stale (expired, unreleased) overlapping holds so they don't trip the
    // active-range EXCLUDE before the sweeper runs.
    await tx.execute(sql`
      UPDATE appointment_holds
      SET released_at = now()
      WHERE doctor_id = ${input.doctorId}::uuid
        AND branch_id = ${input.branchId}::uuid
        AND released_at IS NULL
        AND expires_at <= now()
        AND tstzrange(starts_at, ends_at) && tstzrange(${startsAt.toISOString()}::timestamptz, ${endsAt.toISOString()}::timestamptz)
    `);

    // A confirmed appointment overlapping this range always wins.
    if (await appointmentRangeConflict(tx, input.doctorId, input.branchId, startsAt, endsAt)) {
      throw new ApiError(409, "conflict", "That time is already booked.", [{ field: "starts_at", reason: "slot_taken" }]);
    }

    // Precedence pre-check (CONSTANTS §8): a patient pencil-hold beats an operator
    // hold; a second operator sees "already held". The EXCLUDE is the final guard.
    const overlap = await tx.execute(sql`
      SELECT hold_type FROM appointment_holds
      WHERE doctor_id = ${input.doctorId}::uuid
        AND branch_id = ${input.branchId}::uuid
        AND released_at IS NULL
        AND expires_at > now()
        AND tstzrange(starts_at, ends_at) && tstzrange(${startsAt.toISOString()}::timestamptz, ${endsAt.toISOString()}::timestamptz)
      LIMIT 1
    `);
    const overlapType = (overlap as unknown as { rows: Array<{ hold_type: string }> }).rows[0]?.hold_type;
    if (overlapType === "patient_pencil") {
      throw new ApiError(409, "conflict", "Slot currently being booked by a patient.", [{ field: "starts_at", reason: "patient_pencil" }]);
    }
    if (overlapType === "operator") {
      throw new ApiError(409, "conflict", "That slot is already held by another operator.", [{ field: "starts_at", reason: "operator_hold" }]);
    }

    const expiresAt = new Date(Date.now() + OPERATOR_HOLD_MINUTES * 60_000);
    let holdId: string;
    try {
      const inserted = await tx
        .insert(appointmentHolds)
        .values({
          tenantId: clinicId,
          doctorId: input.doctorId,
          branchId: input.branchId,
          serviceId: input.serviceId,
          heldByUserId: userId,
          holdType: "operator",
          startsAt,
          endsAt,
          expiresAt,
        })
        .returning({ id: appointmentHolds.id });
      holdId = inserted[0]!.id;
    } catch (error) {
      if (isSlotConflict(error)) {
        throw new ApiError(409, "conflict", "Slot currently being booked by a patient.", [{ field: "starts_at", reason: "slot_held" }]);
      }
      throw error;
    }

    await enqueue(queues.holdsReleaseExpired, { tenantId: clinicId, holdId }, { startAfterSeconds: OPERATOR_HOLD_MINUTES * 60 });
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "hold.create",
      targetType: "appointment_hold",
      targetId: holdId,
      requestId: currentRequestId(),
      metadata: { category: "A_silent", holdType: "operator", doctorId: input.doctorId, startsAt: startsAt.toISOString() },
    });

    return {
      id: holdId,
      doctor_id: input.doctorId,
      branch_id: input.branchId,
      service_id: input.serviceId,
      starts_at: startsAt.toISOString(),
      ends_at: endsAt.toISOString(),
      expires_at: expiresAt.toISOString(),
      hold_type: "operator" as const,
    };
  });

  return { hold };
}

export async function releaseOperatorHold(db: Db, userId: string, clinicId: string, holdId: string): Promise<{ released: boolean }> {
  await requirePermission(db, userId, clinicId, PERM_HOLD);

  await runWithTenant(db, clinicId, async (tx) => {
    // Only an OPERATOR hold is releasable here — never reach into a patient pencil-hold.
    const updated = await tx
      .update(appointmentHolds)
      .set({ releasedAt: new Date() })
      .where(and(eq(appointmentHolds.id, holdId), eq(appointmentHolds.holdType, "operator"), isNull(appointmentHolds.releasedAt)))
      .returning({ id: appointmentHolds.id });
    if (updated.length === 0) {
      throw new ApiError(404, "not_found", "Hold not found");
    }
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "hold.release",
      targetType: "appointment_hold",
      targetId: holdId,
      requestId: currentRequestId(),
      metadata: { category: "A_silent", holdType: "operator" },
    });
  });

  return { released: true };
}

async function assertActiveDoctor(tx: DbTransaction, doctorId: string) {
  const rows = await tx.select({ id: doctors.id, status: doctors.status }).from(doctors).where(eq(doctors.id, doctorId)).limit(1);
  if (!rows[0] || rows[0].status !== "active") {
    throw new ApiError(404, "not_found", "Doctor not found");
  }
}

async function assertBranchInTenant(tx: DbTransaction, branchId: string) {
  const rows = await tx.select({ id: branches.id }).from(branches).where(and(eq(branches.id, branchId), eq(branches.status, "active"))).limit(1);
  if (!rows[0]) {
    throw new ApiError(404, "not_found", "Branch not found");
  }
}
