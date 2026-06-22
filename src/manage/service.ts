import { eq, sql } from "drizzle-orm";

import { resolveEntitlements } from "../billing/entitlements.js";
import {
  appointmentManageTokens,
  appointmentStateEvents,
  appointments,
  branches,
  doctors,
  patientAppointmentSlots,
  services,
  tenants,
} from "../db/schema.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";
import { enqueue } from "../jobs/scheduler.js";
import { queues } from "../jobs/queues.js";
import { recordPatientMessage } from "../notifications/service.js";
import {
  appointmentRangeConflict,
  isSlotConflict,
  loadActiveServiceDuration,
  nextTicketNumber,
  resolvePriceEgp,
  slotIsBookable,
} from "../booking/service.js";
import { listDoctorSlots } from "../booking/slots.js";
import { loadQueueSignals } from "../queue/signals.js";
import { transitionAppointment } from "../appointments/state.js";
import { hashOpaqueToken } from "../booking/tokens.js";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";

const CANCEL_CUTOFF_MINUTES = 120; // cancel_cutoff_min / reschedule_cutoff_min (CONSTANTS_AND_ENUMS §1)
const MANAGE_TOKEN_DAYS = 30;
const ACTIVE_STATES = ["Confirmed", "CheckedIn"];

/** Resolve an opaque manage token to its tenant+appointment, bypassing RLS for
 *  the minimal lookup via the SECURITY DEFINER fn (migration 0010). 404 on miss. */
export async function resolveManageToken(db: Db, env: Env, rawToken: string): Promise<{ tenantId: string; appointmentId: string }> {
  const hash = hashOpaqueToken(env.JWT_SECRET, rawToken);
  const result = await db.execute(sql`SELECT tenant_id, appointment_id FROM fn_resolve_manage_token(${hash})`);
  const row = (result as unknown as { rows: Array<{ tenant_id: string; appointment_id: string }> }).rows[0];
  if (!row) {
    throw new ApiError(404, "not_found", "This manage link is invalid or has expired.");
  }
  return { tenantId: row.tenant_id, appointmentId: row.appointment_id };
}

export async function getManageView(db: Db, env: Env, rawToken: string) {
  const { tenantId, appointmentId } = await resolveManageToken(db, env, rawToken);

  return runWithTenant(db, tenantId, async (tx) => {
    const appointment = await loadAppointmentRow(tx, appointmentId);
    const tenant = await tenantRow(tx, tenantId);
    const names = await displayNames(tx, appointment);
    const entitlements = resolveEntitlements(tenant.packageKey);
    const msUntil = appointment.startsAt.getTime() - Date.now();
    const cancelOk = msUntil >= tenant.cancelCutoffMinutes * 60_000;
    const rescheduleOk = msUntil >= tenant.rescheduleCutoffMinutes * 60_000;
    const isActive = ACTIVE_STATES.includes(appointment.state);

    // Flow 5 live queue: two honest numbers + the "running ~N min late" badge,
    // derived from the doctor's open session today (null until Start Clinic).
    const signals = await loadQueueSignals(tx, tenantId, appointment.doctorId, tenant.timezone);

    return {
      appointment_id: appointment.id,
      state: appointment.state,
      clinic: { slug: tenant.slug, name: tenant.displayName },
      doctor: { name: names.doctor },
      service: { name: names.service, duration_minutes: names.serviceDuration },
      branch: { name: names.branchName, city: names.branchCity, address_line: names.branchAddress },
      starts_at: appointment.startsAt.toISOString(),
      ends_at: appointment.endsAt.toISOString(),
      ticket_number: appointment.ticketNumber,
      price_snapshot_egp: appointment.priceSnapshotEgp,
      currency: appointment.currency,
      can_cancel: isActive && cancelOk,
      can_reschedule: isActive && rescheduleOk,
      cutoff_minutes: tenant.cancelCutoffMinutes,
      whatsapp_automation: entitlements.features.whatsappAutomation,
      in_session: signals.inSession,
      now_serving: signals.nowServing,
      delay_minutes: signals.delayMinutes,
      pace_late_minutes: signals.paceLateMinutes,
      with_doctor: appointment.state === "InConsultation",
      manage_token: rawToken,
    };
  });
}

export async function cancelAppointment(db: Db, env: Env, rawToken: string) {
  const { tenantId, appointmentId } = await resolveManageToken(db, env, rawToken);

  return runWithTenant(db, tenantId, async (tx) => {
    const appointment = await loadAppointmentRow(tx, appointmentId);
    const tenant = await tenantRow(tx, tenantId);
    assertWithinCutoff(appointment.startsAt, "cancel", tenant.cancelCutoffMinutes);

    await transitionAppointment(tx, {
      appointmentId,
      tenantId,
      fromStates: ACTIVE_STATES,
      toState: "CancelledByPatient",
      reason: "patient_self_cancel",
    });

    await notifyPatientTouch(tx, tenantId, appointment, "appointment_cancelled");
    await enqueueWaitlistOffer(tenantId, appointment);

    return { appointment_id: appointmentId, state: "CancelledByPatient" as const };
  });
}

export async function rescheduleOptions(db: Db, env: Env, rawToken: string, day: string) {
  const { tenantId, appointmentId } = await resolveManageToken(db, env, rawToken);

  return runWithTenant(db, tenantId, async (tx) => {
    const appointment = await loadAppointmentRow(tx, appointmentId);
    const tenant = await tenantRow(tx, tenantId);
    const serviceDurationMinutes = await loadActiveServiceDuration(tx, appointment.serviceId);

    const slots = await listDoctorSlots(tx, {
      doctorId: appointment.doctorId,
      branchId: appointment.branchId,
      day,
      timezone: tenant.timezone,
      serviceDurationMinutes,
      leadTimeMinutes: tenant.leadTimeMinutes,
    });

    return {
      day,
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

export async function rescheduleAppointment(db: Db, env: Env, rawToken: string, startsAtIso: string) {
  const { tenantId, appointmentId } = await resolveManageToken(db, env, rawToken);
  const startsAt = new Date(startsAtIso);
  if (Number.isNaN(startsAt.getTime())) {
    throw new ApiError(422, "validation_error", "Invalid time", [{ field: "starts_at", reason: "invalid" }]);
  }

  return runWithTenant(db, tenantId, async (tx) => {
    const appointment = await loadAppointmentRow(tx, appointmentId);
    const tenant = await tenantRow(tx, tenantId);
    assertWithinCutoff(appointment.startsAt, "reschedule", tenant.rescheduleCutoffMinutes);

    const serviceDurationMinutes = await loadActiveServiceDuration(tx, appointment.serviceId);
    const endsAt = new Date(startsAt.getTime() + serviceDurationMinutes * 60_000);

    if (
      !(await slotIsBookable(tx, {
        doctorId: appointment.doctorId,
        branchId: appointment.branchId,
        startsAt,
        serviceDurationMinutes,
        timezone: tenant.timezone,
        leadTimeMinutes: tenant.leadTimeMinutes,
      }))
    ) {
      throw new ApiError(422, "validation_error", "That time is not bookable", [{ field: "starts_at", reason: "unavailable" }]);
    }

    // Free the old slot first (drops it from the active EXCLUDE guard) so the new
    // insert can occupy an overlapping range if the patient picked a nearby time.
    await transitionAppointment(tx, {
      appointmentId,
      tenantId,
      fromStates: ACTIVE_STATES,
      toState: "Rescheduled",
      reason: "patient_self_reschedule",
    });

    if (await appointmentRangeConflict(tx, appointment.doctorId, appointment.branchId, startsAt, endsAt)) {
      throw new ApiError(409, "conflict", "That time was just taken", [{ field: "starts_at", reason: "slot_taken" }]);
    }

    const ticketNumber = await nextTicketNumber(tx, appointment.branchId, startsAt, tenant.timezone);
    const priceSnapshotEgp = await resolvePriceEgp(tx, appointment.doctorId, appointment.serviceId);

    let newId: string;
    try {
      const inserted = await tx
        .insert(appointments)
        .values({
          tenantId,
          branchId: appointment.branchId,
          doctorId: appointment.doctorId,
          serviceId: appointment.serviceId,
          patientId: appointment.patientId,
          guardianUserId: appointment.guardianUserId,
          source: "patient_online",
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
      tenantId,
      appointmentId: newId,
      fromState: null,
      toState: "Confirmed",
      reason: "patient_reschedule_target",
      metadata: { rescheduledFrom: appointmentId },
    });

    await tx.insert(patientAppointmentSlots).values({
      appointmentId: newId,
      patientId: appointment.patientId,
      startsAt,
      endsAt,
      status: "active",
    });

    // Re-point the existing manage token to the new appointment (patient keeps
    // their link) and extend its life to 30 days past the new appointment.
    await tx
      .update(appointmentManageTokens)
      .set({ appointmentId: newId, expiresAt: new Date(endsAt.getTime() + MANAGE_TOKEN_DAYS * 24 * 60 * 60_000) })
      .where(eq(appointmentManageTokens.appointmentId, appointmentId));

    await notifyPatientTouch(tx, tenantId, { ...appointment, id: newId, startsAt, endsAt }, "appointment_rescheduled", {
      // appointment.startsAt is still the pre-reschedule time here; `startsAt` is the
      // new slot. rawToken is the patient's manage link (re-pointed to the new appt).
      oldTime: appointment.startsAt.toISOString(),
      newTime: startsAt.toISOString(),
      manageToken: rawToken,
    });
    // The old slot was freed — offer it to the waiting list.
    await enqueueWaitlistOffer(tenantId, appointment);

    return { appointment_id: newId, starts_at: startsAt.toISOString(), ends_at: endsAt.toISOString(), ticket_number: ticketNumber };
  });
}

/* --------------------------------- helpers --------------------------------- */

type AppointmentRow = typeof appointments.$inferSelect;

async function loadAppointmentRow(tx: DbTransaction, appointmentId: string): Promise<AppointmentRow> {
  const rows = await tx.select().from(appointments).where(eq(appointments.id, appointmentId)).limit(1);
  const appointment = rows[0];
  if (!appointment) {
    throw new ApiError(404, "not_found", "Appointment not found");
  }
  return appointment;
}

async function tenantRow(tx: DbTransaction, tenantId: string) {
  const rows = await tx
    .select({
      slug: tenants.slug,
      displayName: tenants.displayName,
      timezone: tenants.timezone,
      packageKey: tenants.packageKey,
      leadTimeMinutes: tenants.leadTimeMinutes,
      cancelCutoffMinutes: tenants.cancelCutoffMinutes,
      rescheduleCutoffMinutes: tenants.rescheduleCutoffMinutes,
    })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  const tenant = rows[0];
  if (!tenant) {
    throw new ApiError(404, "not_found", "Clinic not found");
  }
  return tenant;
}

async function displayNames(tx: DbTransaction, appointment: AppointmentRow) {
  const [doctorRows, serviceRows, branchRows] = await Promise.all([
    tx.select({ displayName: doctors.displayName }).from(doctors).where(eq(doctors.id, appointment.doctorId)).limit(1),
    tx.select({ name: services.name, durationMinutes: services.durationMinutes }).from(services).where(eq(services.id, appointment.serviceId)).limit(1),
    tx.select({ name: branches.name, city: branches.city, addressLine: branches.addressLine }).from(branches).where(eq(branches.id, appointment.branchId)).limit(1),
  ]);
  return {
    doctor: doctorRows[0]?.displayName ?? "",
    service: serviceRows[0]?.name ?? "",
    serviceDuration: serviceRows[0]?.durationMinutes ?? 0,
    branchName: branchRows[0]?.name ?? "",
    branchCity: branchRows[0]?.city ?? "",
    branchAddress: branchRows[0]?.addressLine ?? "",
  };
}

function assertWithinCutoff(startsAt: Date, action: "cancel" | "reschedule", cutoffMinutes: number = CANCEL_CUTOFF_MINUTES) {
  if (startsAt.getTime() - Date.now() < cutoffMinutes * 60_000) {
    throw new ApiError(422, "validation_error", `It's too close to the appointment to ${action} online. Please contact the clinic.`, [
      { field: action, reason: "cutoff_passed" },
    ]);
  }
}

async function notifyPatientTouch(
  tx: DbTransaction,
  tenantId: string,
  appointment: AppointmentRow,
  templateKey: string,
  // Slice 2 D1: extra message DATA the provider layer needs but cannot re-derive at
  // send time (e.g. the reschedule's old/new time, which is lost once the row moves).
  // Data-only — the cancel/reschedule business logic is unchanged.
  extraPayload?: Record<string, unknown>,
) {
  const tenant = await tenantRow(tx, tenantId);
  const entitlements = resolveEntitlements(tenant.packageKey);
  const phoneRows = await tx.execute(sql`
    SELECT phone_e164 FROM patient_phones WHERE patient_id = ${appointment.patientId}::uuid ORDER BY is_primary DESC LIMIT 1
  `);
  const phone = (phoneRows as unknown as { rows: Array<{ phone_e164: string }> }).rows[0]?.phone_e164;
  if (!phone) {
    return;
  }
  const message = await recordPatientMessage(tx, {
    tenantId,
    appointmentId: appointment.id,
    patientId: appointment.patientId,
    recipientPhone: phone,
    templateKey,
    category: "patient_touch",
    automationEnabled: entitlements.features.whatsappAutomation,
    payload: { appointmentId: appointment.id, ...extraPayload },
  });
  await enqueue(queues.notificationsWhatsapp, { tenantId, messageId: message.id });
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
