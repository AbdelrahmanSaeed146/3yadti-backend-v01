import { sql } from "drizzle-orm";

import type { DbTransaction } from "../db/tenant.js";

/**
 * Flow 5 · S6 — the patient-facing live-queue read.
 *
 * The manage-link (PSS-02) and arrival page (PSS-06) show "two honest numbers":
 * the patient's own ticket and the doctor's `now_serving` ticket — plus a
 * "running ~N min late" badge when a delay broadcast has fired. All of it is
 * derived read-only from the existing Flow 5 tables (no patient state is stored
 * here); callers run inside their own `runWithTenant` tenant context.
 *
 * `now_serving` and `delay_minutes` are scoped to TODAY's open session for the
 * doctor, so a future booking (no session yet) correctly returns nulls.
 */
export interface QueueSignals {
  /** The doctor has an open clinic session today (Start Clinic was pressed). */
  inSession: boolean;
  /** Ticket number of the patient currently in consultation (null if none). */
  nowServing: number | null;
  /** Live delay magnitude from the latest delay broadcast (null if none). */
  delayMinutes: number | null;
}

const NONE: QueueSignals = { inSession: false, nowServing: null, delayMinutes: null };

export async function loadQueueSignals(
  tx: DbTransaction,
  tenantId: string,
  doctorId: string,
  timezone: string,
): Promise<QueueSignals> {
  const businessDateResult = await tx.execute(sql`SELECT (now() AT TIME ZONE ${timezone})::date AS d`);
  const businessDate = (businessDateResult as unknown as { rows: Array<{ d: string }> }).rows[0]?.d;
  if (!businessDate) {
    return NONE;
  }

  const sessionResult = await tx.execute(sql`
    SELECT sd.id
    FROM session_doctors sd
    JOIN clinic_sessions cs ON cs.id = sd.session_id
    WHERE sd.tenant_id = ${tenantId}::uuid
      AND sd.doctor_id = ${doctorId}::uuid
      AND cs.business_date = ${businessDate}::date
      AND sd.status = 'open'
    ORDER BY sd.started_at DESC
    LIMIT 1
  `);
  const sessionDoctorId = (sessionResult as unknown as { rows: Array<{ id: string }> }).rows[0]?.id;
  if (!sessionDoctorId) {
    return NONE;
  }

  const nowServingResult = await tx.execute(sql`
    SELECT a.ticket_number
    FROM queue_entries qe
    JOIN appointments a ON a.id = qe.appointment_id
    WHERE qe.session_doctor_id = ${sessionDoctorId}::uuid AND qe.lane = 'in_consultation'
    ORDER BY qe.position ASC
    LIMIT 1
  `);
  const nowServing = (nowServingResult as unknown as { rows: Array<{ ticket_number: number | null }> }).rows[0]?.ticket_number ?? null;

  const delayResult = await tx.execute(sql`
    SELECT (metadata->>'delay_minutes')::int AS delay_minutes
    FROM queue_events
    WHERE session_doctor_id = ${sessionDoctorId}::uuid AND event_type = 'delay_broadcast'
    ORDER BY created_at DESC
    LIMIT 1
  `);
  const delayMinutes = (delayResult as unknown as { rows: Array<{ delay_minutes: number | null }> }).rows[0]?.delay_minutes ?? null;

  return { inSession: true, nowServing, delayMinutes };
}
