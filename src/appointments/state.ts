import { and, eq } from "drizzle-orm";

import { appointmentStateEvents, appointments, patientAppointmentSlots } from "../db/schema.js";
import type { DbTransaction } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";

/**
 * Shared appointment state machine (Flow 4+). Confirm (Flow 3) writes the initial
 * `Confirmed`; every later transition goes through here so the guard, the
 * `appointment_state_events` audit row, and the cross-clinic slot release stay in
 * one place. Must run inside a `runWithTenant` transaction (RLS scoped).
 *
 * States: Confirmed → {CancelledByPatient, CancelledByClinic, Rescheduled, CheckedIn, NoShow}
 *         CheckedIn → {InConsultation, Seen, NoShow}
 * Terminal (frees the slot + drops out of the active EXCLUDE guard):
 *   CancelledByPatient, CancelledByClinic, NoShow, Rescheduled
 */

export const TERMINAL_STATES = ["CancelledByPatient", "CancelledByClinic", "NoShow", "Rescheduled"] as const;

export type AppointmentRow = typeof appointments.$inferSelect;

export async function loadAppointment(tx: DbTransaction, appointmentId: string): Promise<AppointmentRow> {
  const rows = await tx.select().from(appointments).where(eq(appointments.id, appointmentId)).limit(1);
  const appointment = rows[0];
  if (!appointment) {
    throw new ApiError(404, "not_found", "Appointment not found");
  }
  return appointment;
}

export async function transitionAppointment(
  tx: DbTransaction,
  input: {
    appointmentId: string;
    tenantId: string;
    fromStates: string[];
    toState: string;
    reason: string;
    actorUserId?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<AppointmentRow> {
  const appointment = await loadAppointment(tx, input.appointmentId);

  if (!input.fromStates.includes(appointment.state)) {
    throw new ApiError(409, "conflict", `Cannot move appointment from ${appointment.state} to ${input.toState}.`, [
      { field: "state", reason: "invalid_transition" },
    ]);
  }

  const isCancel = input.toState === "CancelledByPatient" || input.toState === "CancelledByClinic";
  await tx
    .update(appointments)
    .set({ state: input.toState, updatedAt: new Date(), ...(isCancel ? { cancelledAt: new Date() } : {}) })
    .where(eq(appointments.id, input.appointmentId));

  await tx.insert(appointmentStateEvents).values({
    tenantId: input.tenantId,
    appointmentId: input.appointmentId,
    fromState: appointment.state,
    toState: input.toState,
    reason: input.reason,
    ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
    ...(input.metadata ? { metadata: input.metadata } : {}),
  });

  // Terminal states free the cross-clinic per-person slot so the patient can
  // rebook and overlap checks elsewhere stop counting this slot.
  if ((TERMINAL_STATES as readonly string[]).includes(input.toState)) {
    await tx
      .update(patientAppointmentSlots)
      .set({ status: "cancelled" })
      .where(and(eq(patientAppointmentSlots.appointmentId, input.appointmentId), eq(patientAppointmentSlots.status, "active")));
  }

  return { ...appointment, state: input.toState };
}
