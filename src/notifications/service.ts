import { notificationMessages } from "../db/schema.js";
import type { DbTransaction } from "../db/tenant.js";

/**
 * Patient-service notification ledger.
 *
 * Flow 3 only WRITES ledger rows (the database is the source of truth). The
 * `notifications.whatsapp` worker later renders + simulates delivery and writes
 * `whatsapp_ledger`. Correctness of the funnel never depends on the worker —
 * OTP codes are returned in dev, and the manage link is returned in the confirm
 * response, so a clinic with no running worker still books.
 */

export type PatientMessageCategory = "otp" | "service" | "patient_touch";

export type RecordPatientMessageInput = {
  tenantId: string;
  appointmentId?: string | null;
  patientId?: string | null;
  recipientPhone: string;
  templateKey: string;
  category: PatientMessageCategory;
  /** From resolved entitlements: whether the clinic's tier sends automated WhatsApp. */
  automationEnabled: boolean;
  payload?: Record<string, unknown>;
};

/** Published credit weights (CONSTANTS_AND_ENUMS): OTP 0, utility/service 1, marketing 15. */
export function creditWeightFor(templateKey: string, category: PatientMessageCategory): number {
  if (category === "otp") {
    return 0;
  }

  if (templateKey.startsWith("marketing")) {
    return 15;
  }

  return 1;
}

export type TeamMessageInput = {
  /** The INVITING clinic — scopes the row for audit + credit (a team message is never patient-facing). */
  tenantId: string;
  recipientPhone: string;
  templateKey: string;
  /** From resolved entitlements: whether the clinic's tier sends automated WhatsApp. */
  automationEnabled: boolean;
  payload?: Record<string, unknown>;
};

/**
 * Operational team/staff message ledger (e.g. team_invite). Distinct from the
 * patient-service ledger: no patient/appointment, its own `team` thread.
 *
 * Credit: a utility-weight (1) clinic message — NOT OTP, so it is gated by the
 * WhatsApp-automation paywall exactly like any other non-OTP send. On Free it is
 * `skipped`; the invitee still joins via the universal fallback (log in with
 * phone+OTP → accept the pending-invitation card, OPR-02), so a skip never blocks
 * team-building. Scoped to the inviting clinic's tenant for audit + wallet debit.
 */
export async function recordTeamMessage(tx: DbTransaction, input: TeamMessageInput) {
  const weight = input.templateKey.startsWith("marketing") ? 15 : 1;
  const willSend = input.automationEnabled;
  const status = willSend ? "queued" : "skipped";
  const creditCost = willSend && weight > 0 ? weight : 0;

  const inserted = await tx
    .insert(notificationMessages)
    .values({
      tenantId: input.tenantId,
      appointmentId: null,
      patientId: null,
      recipientPhone: input.recipientPhone,
      thread: "team",
      templateKey: input.templateKey,
      category: "team",
      status,
      creditWeight: weight,
      creditCost,
      payload: input.payload ?? {},
    })
    .returning({ id: notificationMessages.id, status: notificationMessages.status });

  return inserted[0]!;
}

export async function recordPatientMessage(tx: DbTransaction, input: RecordPatientMessageInput) {
  const weight = creditWeightFor(input.templateKey, input.category);
  // OTP is always free and always sends. Other patient-service automation only
  // sends on paid tiers; on Free it is 'skipped' — the patient keeps the
  // copy/share manage link surfaced in the funnel UI instead.
  const willSend = input.category === "otp" || input.automationEnabled;
  const status = willSend ? "queued" : "skipped";
  const creditCost = willSend && weight > 0 ? weight : 0;

  const inserted = await tx
    .insert(notificationMessages)
    .values({
      tenantId: input.tenantId,
      appointmentId: input.appointmentId ?? null,
      patientId: input.patientId ?? null,
      recipientPhone: input.recipientPhone,
      thread: "patient_service",
      templateKey: input.templateKey,
      category: input.category,
      status,
      creditWeight: weight,
      creditCost,
      payload: input.payload ?? {},
    })
    .returning({ id: notificationMessages.id, status: notificationMessages.status });

  return inserted[0]!;
}
