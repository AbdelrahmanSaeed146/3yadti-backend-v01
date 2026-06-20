import { eq, sql } from "drizzle-orm";

import { loadAppointment, transitionAppointment, type AppointmentRow } from "../appointments/state.js";
import { writeAuditLog } from "../audit/service.js";
import { hasPermission, requirePermission } from "../auth/permissions.js";
import { resolveEntitlements } from "../billing/entitlements.js";
import {
  appointmentRangeConflict,
  isSlotConflict,
  loadActiveServiceDuration,
  nextTicketNumber,
  resolvePriceEgp,
  slotIsBookable,
} from "../booking/service.js";
import { listDoctorSlots } from "../booking/slots.js";
import type { Db } from "../db/client.js";
import { appointmentManageTokens, appointmentStateEvents, appointments, doctors, patientAppointmentSlots, tenants } from "../db/schema.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { getRequestContext } from "../http/middleware/request-context.js";
import { ApiError } from "../http/errors.js";
import { queues } from "../jobs/queues.js";
import { enqueue } from "../jobs/scheduler.js";
import { recordPatientMessage } from "../notifications/service.js";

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
