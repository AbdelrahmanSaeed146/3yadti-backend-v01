import { sql } from "drizzle-orm";

import { writeAuditLog } from "../audit/service.js";
import { requirePermission } from "../auth/permissions.js";
import { requestOtp, verifyOperatorOtpChallenge } from "../auth/service.js";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { getRequestContext } from "../http/middleware/request-context.js";
import { ApiError } from "../http/errors.js";
import { assertPatientVisible } from "./operator.js";

/**
 * Flow 7 · S3 — operator-assisted phone change (M-PHONE) + erasure (M-ERASE-OP).
 *
 * Both are two-step: the operator triggers an OTP to a phone, the PATIENT reads
 * the code back, the operator enters it. The actor is the operator (no session is
 * issued for the patient). `patient.change_phone` / `patient.erase` are O/M/R only
 * (doctors 403 at the gate), so no own-scope branch is needed.
 *
 *   Phone change (§P3.7): OTP fires to the NEW number; if it already belongs to
 *   another patient/user → blocked ("contact support") — merging humans is a
 *   support job. Patient-touch Category B.
 *
 *   Erasure (§P6.17): per-clinic ("erase me here") anonymize-in-place — set
 *   patient_clinic_profiles.erased_at, kill reminders/marketing, record a
 *   patient_erasure_requests row; bookings stay as anonymous shells (history kept).
 *   The ONE blocker is a future booking (Category C — "cancel first, erase after"),
 *   checked before the OTP and again at confirm. The patient confirms by OTP on
 *   their OWN number — the operator alone can't erase anyone.
 */

const reqId = () => getRequestContext()?.requestId ?? "system";

// Future bookings that block erasure (Category C). InConsultation/Seen are in/past
// the room and never block.
const FUTURE_ACTIVE = sql`'Confirmed', 'Reminded', 'AwaitingConfirm', 'CheckedIn'`;

type OtpResult = { challenge_id: string; expires_at: string; delivery: unknown };

/* ----------------------------- phone change ------------------------------ */

export async function requestPatientPhoneChangeOtp(
  db: Db,
  env: Env,
  userId: string,
  clinicId: string,
  patientId: string,
  newPhone: string,
): Promise<OtpResult> {
  await requirePermission(db, userId, clinicId, "patient.change_phone");
  const target = newPhone.trim();

  await runWithTenant(db, clinicId, async (tx) => {
    await assertPatientVisible(tx, clinicId, patientId, null);
    const current = await primaryPatientPhone(tx, patientId);
    if (current && current === target) {
      throw new ApiError(422, "validation_error", "That is already this patient's number", [{ field: "phone", reason: "same_number" }]);
    }
    if (await phoneTakenByOther(tx, patientId, target)) {
      throw new ApiError(409, "conflict", "That number already belongs to another patient. Please contact support.", [{ field: "phone", reason: "number_taken" }]);
    }
  });

  // Purpose stays patient_login (replay protection unchanged); only the delivered
  // message copy is specialised to the phone-change template. The OTP goes to the
  // PATIENT's phone — the operator triggers it, the patient reads it back.
  const challenge = await requestOtp(db, env, { phoneE164: target, surface: "patient", purpose: "patient_login", messageTemplate: "phone_change_otp" });
  return { challenge_id: challenge.challengeId, expires_at: challenge.expiresAt.toISOString(), delivery: challenge.delivery };
}

export async function confirmPatientPhoneChange(
  db: Db,
  env: Env,
  userId: string,
  clinicId: string,
  patientId: string,
  challengeId: string,
  code: string,
): Promise<{ new_phone: string }> {
  await requirePermission(db, userId, clinicId, "patient.change_phone");
  const { phoneE164: newPhone } = await verifyOperatorOtpChallenge(db, env, challengeId, code);

  return runWithTenant(db, clinicId, async (tx) => {
    await assertPatientVisible(tx, clinicId, patientId, null);
    if (await phoneTakenByOther(tx, patientId, newPhone)) {
      throw new ApiError(409, "conflict", "That number already belongs to another patient. Please contact support.", [{ field: "phone", reason: "number_taken" }]);
    }

    const updated = await tx.execute(sql`
      UPDATE patient_phones SET phone_e164 = ${newPhone}, verified_at = now()
      WHERE patient_id = ${patientId}::uuid AND is_primary = true RETURNING id
    `);
    if (rows(updated).length === 0) {
      await tx.execute(sql`INSERT INTO patient_phones (patient_id, phone_e164, is_primary, verified_at) VALUES (${patientId}::uuid, ${newPhone}, true, now())`);
    }

    const puid = await patientPrimaryUserId(tx, patientId);
    if (puid) {
      await tx.execute(sql`UPDATE user_phones SET phone_e164 = ${newPhone}, verified_at = now() WHERE user_id = ${puid}::uuid AND is_primary = true`);
    }

    await writeAuditLog(tx, {
      action: "patient.change_phone",
      targetType: "patient",
      targetId: patientId,
      tenantId: clinicId,
      actorUserId: userId,
      requestId: reqId(),
      metadata: { category: "B_patient_touch", new_phone: newPhone },
    });
    return { new_phone: newPhone };
  });
}

/* -------------------------------- erasure -------------------------------- */

export async function requestPatientErasureOtp(
  db: Db,
  env: Env,
  userId: string,
  clinicId: string,
  patientId: string,
): Promise<OtpResult> {
  await requirePermission(db, userId, clinicId, "patient.erase");

  const phone = await runWithTenant(db, clinicId, async (tx) => {
    await assertPatientVisible(tx, clinicId, patientId, null);
    await assertNoFutureBooking(tx, clinicId, patientId); // Category C — before the OTP
    const p = await primaryPatientPhone(tx, patientId);
    if (!p) {
      throw new ApiError(422, "validation_error", "This patient has no phone to confirm erasure", [{ field: "phone", reason: "missing" }]);
    }
    return p;
  });

  // Purpose stays patient_login (replay protection unchanged); only the delivered
  // copy is specialised to the erasure-confirmation template. This wires the existing
  // erasure_otp template (kept in sync across the simulator + Meta map) without a
  // distinct OTP purpose — a purely cosmetic, safe specialisation.
  const challenge = await requestOtp(db, env, { phoneE164: phone, surface: "patient", purpose: "patient_login", messageTemplate: "erasure_otp" });
  return { challenge_id: challenge.challengeId, expires_at: challenge.expiresAt.toISOString(), delivery: challenge.delivery };
}

export async function confirmPatientErasure(
  db: Db,
  env: Env,
  userId: string,
  clinicId: string,
  patientId: string,
  challengeId: string,
  code: string,
): Promise<{ erased: true; clinics_erased: number }> {
  await requirePermission(db, userId, clinicId, "patient.erase");
  const { phoneE164: confirmedPhone } = await verifyOperatorOtpChallenge(db, env, challengeId, code);

  return runWithTenant(db, clinicId, async (tx) => {
    await assertPatientVisible(tx, clinicId, patientId, null);
    const phone = await primaryPatientPhone(tx, patientId);
    if (!phone || phone !== confirmedPhone) {
      // The confirming code must belong to the patient's own number — the patient
      // confirmed, not a stray challenge.
      throw new ApiError(401, "unauthenticated", "OTP did not match the patient's number");
    }
    await assertNoFutureBooking(tx, clinicId, patientId); // race re-check

    const erased = await tx.execute(sql`
      UPDATE patient_clinic_profiles
      SET erased_at = now(), marketing_opt_in = false, reminders_enabled = false, updated_at = now()
      WHERE tenant_id = ${clinicId}::uuid AND patient_id = ${patientId}::uuid AND erased_at IS NULL
      RETURNING id
    `);
    const count = rows(erased).length;

    const puid = await patientPrimaryUserId(tx, patientId);
    await tx.execute(sql`
      INSERT INTO patient_erasure_requests (user_id, tenant_id, scope, status, clinics_erased, completed_at)
      VALUES (${puid}, ${clinicId}::uuid, 'clinic', 'completed', ${count}, now())
    `);

    await writeAuditLog(tx, {
      action: "patient.erase",
      targetType: "patient",
      targetId: patientId,
      tenantId: clinicId,
      actorUserId: userId,
      requestId: reqId(),
      metadata: { category: "C_destructive", scope: "clinic", patient_confirmed: true },
    });
    return { erased: true as const, clinics_erased: count };
  });
}

/* -------------------------------- helpers -------------------------------- */

function rows(result: unknown): unknown[] {
  return (result as { rows?: unknown[] }).rows ?? [];
}

async function primaryPatientPhone(tx: DbTransaction, patientId: string): Promise<string | null> {
  const r = await tx.execute(sql`
    SELECT phone_e164 FROM patient_phones WHERE patient_id = ${patientId}::uuid ORDER BY is_primary DESC, created_at ASC LIMIT 1
  `);
  return (r as unknown as { rows: Array<{ phone_e164: string }> }).rows[0]?.phone_e164 ?? null;
}

async function patientPrimaryUserId(tx: DbTransaction, patientId: string): Promise<string | null> {
  const r = await tx.execute(sql`SELECT primary_user_id FROM patients WHERE id = ${patientId}::uuid LIMIT 1`);
  return (r as unknown as { rows: Array<{ primary_user_id: string | null }> }).rows[0]?.primary_user_id ?? null;
}

/** A phone is "taken" if another patient holds it, or a user other than this
 *  patient's own account holds it (merging humans is a support job). */
async function phoneTakenByOther(tx: DbTransaction, patientId: string, phone: string): Promise<boolean> {
  const puid = await patientPrimaryUserId(tx, patientId);
  const r = await tx.execute(sql`
    SELECT 1 WHERE
      EXISTS (SELECT 1 FROM patient_phones pp WHERE pp.phone_e164 = ${phone} AND pp.patient_id <> ${patientId}::uuid)
      OR EXISTS (SELECT 1 FROM user_phones up WHERE up.phone_e164 = ${phone} AND up.user_id IS DISTINCT FROM ${puid})
  `);
  return rows(r).length > 0;
}

async function assertNoFutureBooking(tx: DbTransaction, clinicId: string, patientId: string): Promise<void> {
  const r = await tx.execute(sql`
    SELECT 1 FROM appointments
    WHERE tenant_id = ${clinicId}::uuid AND patient_id = ${patientId}::uuid
      AND starts_at > now() AND state IN (${FUTURE_ACTIVE}) LIMIT 1
  `);
  if (rows(r).length > 0) {
    throw new ApiError(409, "conflict", "Cancel this patient's upcoming bookings before erasing their data here.", [{ field: "erasure", reason: "future_booking" }]);
  }
}
