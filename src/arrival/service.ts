import { sql } from "drizzle-orm";

import { normalizePhoneToE164 } from "../auth/phone.js";
import { transitionAppointment } from "../appointments/state.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";
import { hashOpaqueToken } from "../booking/tokens.js";
import { loadQueueSignals } from "../queue/signals.js";
import { listedTenantIdBySlug } from "../public-discovery/service.js";
import { tenants } from "../db/schema.js";
import { eq } from "drizzle-orm";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";

/**
 * Flow 4 arrival / check-in.
 *
 * Check-in requires the clinic-door QR (an `arrival_tokens` capability) or a
 * reception action — NEVER the manage link. The manage token cannot reach this
 * endpoint. The clinic_slug → tenant resolution uses the public, non-RLS slug
 * index (`listedTenantIdBySlug`); identity is the patient's phone.
 *
 * `now_serving` (the live queue head) belongs to Flow 5; it is null until then.
 * The `CheckedIn` state this writes is exactly what the Flow 5 queue will consume.
 */

export async function getArrival(db: Db, _env: Env, clinicSlug: string, phoneRaw?: string) {
  const tenantId = await listedTenantIdBySlug(db, clinicSlug);
  const phone = phoneRaw ? normalizePhoneToE164(phoneRaw) : null;

  return runWithTenant(db, tenantId, async (tx) => {
    const tenant = await tenantRow(tx, tenantId);
    const appointment = phone ? await todaysAppointment(tx, phone, tenant.timezone) : null;
    // Flow 5 live queue: the now-serving ticket + delay badge from the doctor's
    // open session today (null when no session / no booking on this number).
    const signals = appointment ? await loadQueueSignals(tx, tenantId, appointment.doctorId, tenant.timezone) : null;

    return {
      clinic: { slug: tenant.slug, name: tenant.displayName },
      // Clinic payment methods are revealed only on this post-QR page; the
      // per-clinic payment-methods config is a separate concern (not yet stored),
      // so this is an empty list for now (documented).
      payment_methods: [] as Array<{ kind: string; label: string }>,
      checked_in: appointment ? appointment.state === "CheckedIn" : false,
      booking: appointment
        ? {
            appointment_id: appointment.id,
            ticket_number: appointment.ticketNumber,
            state: appointment.state,
            starts_at: appointment.startsAt.toISOString(),
          }
        : null,
      now_serving: signals?.nowServing ?? null,
      delay_minutes: signals?.delayMinutes ?? null,
      pace_late_minutes: signals?.paceLateMinutes ?? null,
    };
  });
}

export async function checkIn(db: Db, env: Env, clinicSlug: string, input: { arrivalToken: string; phone: string }) {
  const tenantId = await listedTenantIdBySlug(db, clinicSlug);
  const phone = normalizePhoneToE164(input.phone);
  if (!phone) {
    throw new ApiError(422, "validation_error", "Invalid phone number", [{ field: "phone", reason: "invalid" }]);
  }

  return runWithTenant(db, tenantId, async (tx) => {
    // The clinic-door QR token proves physical presence. No token → no check-in
    // (this is the rule that blocks self-check-in from the manage link).
    const hash = hashOpaqueToken(env.JWT_SECRET, input.arrivalToken);
    const tokenRows = await tx.execute(sql`
      SELECT id FROM arrival_tokens WHERE tenant_id = ${tenantId}::uuid AND token_hash = ${hash} AND status = 'active' AND revoked_at IS NULL LIMIT 1
    `);
    if ((tokenRows as unknown as { rows: unknown[] }).rows.length === 0) {
      throw new ApiError(403, "forbidden", "Check-in must be done at the clinic. Scan the clinic QR or ask reception.", [
        { field: "arrival_token", reason: "invalid" },
      ]);
    }

    const tenant = await tenantRow(tx, tenantId);
    const appointment = await todaysAppointment(tx, phone, tenant.timezone);
    if (!appointment) {
      throw new ApiError(404, "not_found", "No booking found for this number today.");
    }
    if (appointment.state === "CheckedIn") {
      return { appointment_id: appointment.id, state: "CheckedIn" as const, ticket_number: appointment.ticketNumber };
    }

    await transitionAppointment(tx, {
      appointmentId: appointment.id,
      tenantId,
      fromStates: ["Confirmed"],
      toState: "CheckedIn",
      reason: "patient_check_in",
    });

    return { appointment_id: appointment.id, state: "CheckedIn" as const, ticket_number: appointment.ticketNumber };
  });
}

async function tenantRow(tx: DbTransaction, tenantId: string) {
  const rows = await tx
    .select({ slug: tenants.slug, displayName: tenants.displayName, timezone: tenants.timezone })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  const tenant = rows[0];
  if (!tenant) {
    throw new ApiError(404, "not_found", "Clinic not found");
  }
  return tenant;
}

async function todaysAppointment(tx: DbTransaction, phone: string, timezone: string) {
  const result = await tx.execute(sql`
    SELECT a.id, a.doctor_id, a.ticket_number, a.state, a.starts_at
    FROM appointments a
    JOIN patient_phones pp ON pp.patient_id = a.patient_id
    WHERE pp.phone_e164 = ${phone}
      AND a.state IN ('Confirmed', 'CheckedIn', 'InConsultation')
      AND (a.starts_at AT TIME ZONE ${timezone})::date = (now() AT TIME ZONE ${timezone})::date
    ORDER BY a.starts_at ASC
    LIMIT 1
  `);
  const row = (result as unknown as { rows: Array<{ id: string; doctor_id: string; ticket_number: number | null; state: string; starts_at: string }> }).rows[0];
  if (!row) {
    return null;
  }
  return { id: row.id, doctorId: row.doctor_id, ticketNumber: row.ticket_number, state: row.state, startsAt: new Date(row.starts_at) };
}
