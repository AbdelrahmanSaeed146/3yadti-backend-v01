import { sql } from "drizzle-orm";

import type { DbTransaction } from "../db/tenant.js";

/**
 * Flow 5 · S6 — the patient-facing live-queue read.
 *
 * The manage-link (PSS-02) and arrival page (PSS-06) show "two honest numbers":
 * the patient's own ticket and the doctor's `now_serving` ticket — plus a
 * "running ~N min late" badge. Two independent things can make that badge true:
 *   • `delayMinutes` — the operator's MANUAL delay broadcast (the human says so;
 *     this also fired WhatsApp messages, §0 noise law).
 *   • `paceLateMinutes` — the AUTO badge of CONSTANTS §13: fires when the live
 *     consultation is ≥ 5 min past its expected end (actual-vs-expected
 *     duration). Display-only — it messages no one.
 * The patient sees the larger of the two (the frontend takes the max). All of it
 * is derived read-only from the existing Flow 5 tables (no patient state is
 * stored here); callers run inside their own `runWithTenant` tenant context.
 *
 * All three signals are scoped to TODAY's open session for the doctor, so a
 * future booking (no session yet) correctly returns nulls.
 */
export interface QueueSignals {
  /** The doctor has an open clinic session today (Start Clinic was pressed). */
  inSession: boolean;
  /** Ticket number of the patient currently in consultation (null if none). */
  nowServing: number | null;
  /** Live delay magnitude from the latest delay broadcast (null if none). */
  delayMinutes: number | null;
  /**
   * CONSTANTS §13 auto late-pace badge: whole minutes the live consultation is
   * past its expected end, surfaced only when ≥ 5 (else null). Distinct from the
   * manual `delayMinutes` broadcast — computed from the current consultation's
   * actual-vs-expected duration, and messages no one.
   */
  paceLateMinutes: number | null;
}

// CONSTANTS §13: the patient-facing "running ~N min late" badge fires when the
// doctor is ≥ 5 min behind expected pace (vs the operator over-run alert at 30).
const LATE_PACE_THRESHOLD_MINUTES = 5;

const NONE: QueueSignals = { inSession: false, nowServing: null, delayMinutes: null, paceLateMinutes: null };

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

  // CONSTANTS §13 auto late-pace: the same actual-vs-expected duration the operator
  // over-run alert uses (`loadOverRun`), but the patient-facing badge fires from 5
  // min, not 30. Mirrors that query exactly so the two stay consistent.
  const paceResult = await tx.execute(sql`
    SELECT floor(EXTRACT(EPOCH FROM (now() - (qe.consultation_started_at + make_interval(mins => s.duration_minutes)))) / 60)::int AS late_minutes
    FROM queue_entries qe
    JOIN appointments a ON a.id = qe.appointment_id
    JOIN services s ON s.id = a.service_id
    WHERE qe.session_doctor_id = ${sessionDoctorId}::uuid
      AND qe.lane = 'in_consultation'
      AND qe.consultation_started_at IS NOT NULL
    ORDER BY qe.position ASC
    LIMIT 1
  `);
  const lateRaw = (paceResult as unknown as { rows: Array<{ late_minutes: number | null }> }).rows[0]?.late_minutes ?? null;
  const paceLateMinutes = lateRaw != null && lateRaw >= LATE_PACE_THRESHOLD_MINUTES ? lateRaw : null;

  return { inSession: true, nowServing, delayMinutes, paceLateMinutes };
}
