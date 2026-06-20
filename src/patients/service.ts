import { and, desc, eq, gt, lt, sql } from "drizzle-orm";

import { ensureUserByPhoneInTransaction } from "../auth/service.js";
import {
  dependents,
  patientAppointmentSlots,
  patientClinicProfiles,
  patientConsents,
  patientPhones,
  patients,
} from "../db/schema.js";
import { ApiError } from "../http/errors.js";
import type { DbTransaction } from "../db/tenant.js";

/**
 * Patient identity for the booking funnel.
 *
 * patients / patient_phones / dependents are GLOBAL (no tenant RLS) like
 * users / user_phones — one person may be seen at many clinics. The per-clinic
 * boundary is patient_clinic_profiles (tenant-scoped), which also holds the
 * marketing opt-in / reminders switches. All writes happen inside the caller's
 * tenant transaction (so the tenant-scoped rows pass RLS).
 */

export type BookingPatientDraft = {
  phoneE164: string;
  accountHolderName: string;
  accountHolderDob?: string | null;
  accountHolderGender?: string | null;
  whoFor: "me" | "dependent";
  dependent?: { name: string; dob?: string | null; gender?: string | null } | null;
  marketingOptIn: boolean;
};

export type ResolvedBookingPatient = {
  patientId: string;
  guardianUserId: string;
  recipientPhone: string;
};

export async function resolveBookingPatient(
  tx: DbTransaction,
  tenantId: string,
  draft: BookingPatientDraft,
  source: string,
): Promise<ResolvedBookingPatient> {
  const guardian = await ensureUserByPhoneInTransaction(tx, draft.phoneE164, draft.accountHolderName || draft.phoneE164);

  const patientId =
    draft.whoFor === "dependent" && draft.dependent
      ? await createDependentPatient(tx, guardian.id, draft.dependent)
      : await ensureSelfPatient(tx, guardian.id, {
          name: draft.accountHolderName,
          dob: draft.accountHolderDob ?? null,
          gender: draft.accountHolderGender ?? null,
        });

  await ensurePatientPhone(tx, patientId, draft.phoneE164);
  await upsertClinicProfile(tx, tenantId, patientId, draft.marketingOptIn);
  await recordConsents(tx, tenantId, patientId, draft.marketingOptIn, source);

  // The account holder's phone receives all messages, including for dependents.
  return { patientId, guardianUserId: guardian.id, recipientPhone: draft.phoneE164 };
}

export type WalkinPatientInput = {
  name: string;
  phoneE164: string;
  /** Skip-OTP: leave the number unverified so nothing ever messages it. */
  skipVerification: boolean;
};

/**
 * Walk-in identity (Flow 5 · S3). Mirrors {@link resolveBookingPatient} but
 * controls phone verification: a skip-OTP walk-in leaves the number UNVERIFIED
 * (verified_at null) so the §0 noise law holds — nothing ever messages it until
 * a later `verified` walkin_verification_event. A normal walk-in is verified at
 * the desk. The marketing opt-in tick is Wave 1, so walk-ins never grant
 * marketing consent here.
 */
export async function resolveWalkinPatient(
  tx: DbTransaction,
  tenantId: string,
  input: WalkinPatientInput,
  source: string,
): Promise<ResolvedBookingPatient> {
  const guardian = await ensureUserByPhoneInTransaction(tx, input.phoneE164, input.name || input.phoneE164);
  const patientId = await ensureSelfPatient(tx, guardian.id, { name: input.name, dob: null, gender: null });

  // onConflictDoNothing preserves a phone already verified by a prior real
  // booking; a brand-new skipped number is stored unverified.
  await tx
    .insert(patientPhones)
    .values({ patientId, phoneE164: input.phoneE164, verifiedAt: input.skipVerification ? null : new Date() })
    .onConflictDoNothing();

  await upsertClinicProfile(tx, tenantId, patientId, false);
  await recordConsents(tx, tenantId, patientId, false, source);

  return { patientId, guardianUserId: guardian.id, recipientPhone: input.phoneE164 };
}

export type ManualBookingPatientInput =
  | { kind: "existing"; patientId: string }
  | { kind: "new"; name: string; dob?: string | null; gender?: string | null; dependent: boolean };

export type ResolvedManualPatient = {
  patientId: string;
  guardianUserId: string | null;
  recipientPhone: string;
  /** patient_phones.verified_at present — drives the §0 noise law (message only verified numbers). */
  phoneVerified: boolean;
};

/**
 * Manual booking identity (Flow 6 · S3) — the operator mirror of the patient
 * funnel taken over the phone. Two shapes:
 *   - existing : the operator searched a phone and picked a known patient; we
 *     resolve their guardian + already-verified primary phone, and just touch
 *     the clinic profile (never clobbering their marketing opt-in).
 *   - new      : an unknown number → register a self patient or a dependent on
 *     it, but leave a BRAND-NEW number UNVERIFIED (the patient isn't here, so no
 *     OTP now — §0 noise law: nothing messages it until they verify later).
 *     onConflictDoNothing preserves a number a prior real booking already verified.
 */
export async function resolveManualBookingPatient(
  tx: DbTransaction,
  tenantId: string,
  phoneE164: string,
  input: ManualBookingPatientInput,
  source: string,
): Promise<ResolvedManualPatient> {
  if (input.kind === "existing") {
    const rows = await tx
      .select({ id: patients.id, primaryUserId: patients.primaryUserId })
      .from(patients)
      .where(eq(patients.id, input.patientId))
      .limit(1);
    const patient = rows[0];
    if (!patient) {
      throw new ApiError(404, "not_found", "Patient not found");
    }

    let guardianUserId = patient.primaryUserId ?? null;
    if (!guardianUserId) {
      const dep = await tx
        .select({ guardianUserId: dependents.guardianUserId })
        .from(dependents)
        .where(eq(dependents.patientId, input.patientId))
        .orderBy(desc(dependents.createdAt))
        .limit(1);
      guardianUserId = dep[0]?.guardianUserId ?? null;
    }

    await ensureClinicProfileSeen(tx, tenantId, input.patientId);
    await recordConsents(tx, tenantId, input.patientId, false, source);

    const phone = await primaryPatientPhone(tx, input.patientId);
    return {
      patientId: input.patientId,
      guardianUserId,
      recipientPhone: phone?.phoneE164 ?? phoneE164,
      phoneVerified: phone ? phone.verified : false,
    };
  }

  // new — register on this phone; a brand-new number stays unverified.
  const guardian = await ensureUserByPhoneInTransaction(tx, phoneE164, input.name || phoneE164);
  const patientId = input.dependent
    ? await createDependentPatient(tx, guardian.id, { name: input.name, dob: input.dob ?? null, gender: input.gender ?? null })
    : await ensureSelfPatient(tx, guardian.id, { name: input.name, dob: input.dob ?? null, gender: input.gender ?? null });

  await tx.insert(patientPhones).values({ patientId, phoneE164, verifiedAt: null }).onConflictDoNothing();
  await ensureClinicProfileSeen(tx, tenantId, patientId);
  await recordConsents(tx, tenantId, patientId, false, source);

  const phone = await primaryPatientPhone(tx, patientId);
  return {
    patientId,
    guardianUserId: guardian.id,
    recipientPhone: phoneE164,
    phoneVerified: phone ? phone.verified : false,
  };
}

async function primaryPatientPhone(tx: DbTransaction, patientId: string): Promise<{ phoneE164: string; verified: boolean } | null> {
  const result = await tx.execute(
    sql`SELECT phone_e164, verified_at FROM patient_phones WHERE patient_id = ${patientId}::uuid ORDER BY is_primary DESC, created_at ASC LIMIT 1`,
  );
  const row = (result as unknown as { rows: Array<{ phone_e164: string; verified_at: string | null }> }).rows[0];
  return row ? { phoneE164: row.phone_e164, verified: row.verified_at != null } : null;
}

/** Touch the per-clinic profile without clobbering an existing marketing opt-in. */
async function ensureClinicProfileSeen(tx: DbTransaction, tenantId: string, patientId: string) {
  await tx
    .insert(patientClinicProfiles)
    .values({ tenantId, patientId, marketingOptIn: false, lastSeenAt: new Date() })
    .onConflictDoUpdate({
      target: [patientClinicProfiles.tenantId, patientClinicProfiles.patientId],
      set: { lastSeenAt: new Date(), updatedAt: new Date() },
    });
}

async function ensureSelfPatient(
  tx: DbTransaction,
  userId: string,
  details: { name: string; dob: string | null; gender: string | null },
) {
  const existing = await tx
    .select({ id: patients.id })
    .from(patients)
    .where(eq(patients.primaryUserId, userId))
    .orderBy(desc(patients.createdAt))
    .limit(1);

  if (existing[0]) {
    return existing[0].id;
  }

  const inserted = await tx
    .insert(patients)
    .values({
      primaryUserId: userId,
      displayName: details.name || "Patient",
      dateOfBirth: details.dob,
      gender: details.gender,
    })
    .returning({ id: patients.id });

  return inserted[0]!.id;
}

async function createDependentPatient(
  tx: DbTransaction,
  guardianUserId: string,
  dependent: { name: string; dob?: string | null; gender?: string | null },
) {
  const inserted = await tx
    .insert(patients)
    .values({
      displayName: dependent.name || "Dependent",
      dateOfBirth: dependent.dob ?? null,
      gender: dependent.gender ?? null,
    })
    .returning({ id: patients.id });
  const patientId = inserted[0]!.id;

  await tx
    .insert(dependents)
    .values({ guardianUserId, patientId, relationship: "dependent" })
    .onConflictDoNothing();

  return patientId;
}

async function ensurePatientPhone(tx: DbTransaction, patientId: string, phoneE164: string) {
  await tx
    .insert(patientPhones)
    .values({ patientId, phoneE164, verifiedAt: new Date() })
    .onConflictDoNothing();
}

async function upsertClinicProfile(tx: DbTransaction, tenantId: string, patientId: string, marketingOptIn: boolean) {
  await tx
    .insert(patientClinicProfiles)
    .values({ tenantId, patientId, marketingOptIn, lastSeenAt: new Date() })
    .onConflictDoUpdate({
      target: [patientClinicProfiles.tenantId, patientClinicProfiles.patientId],
      set: { marketingOptIn, lastSeenAt: new Date(), updatedAt: new Date() },
    });
}

async function recordConsents(
  tx: DbTransaction,
  tenantId: string,
  patientId: string,
  marketingOptIn: boolean,
  source: string,
) {
  await tx.insert(patientConsents).values({
    tenantId,
    patientId,
    kind: "service",
    source,
    state: "granted",
  });

  if (marketingOptIn) {
    await tx.insert(patientConsents).values({
      tenantId,
      patientId,
      kind: "marketing",
      source,
      state: "granted",
    });
  }
}

/**
 * Cross-clinic, per-person overlap check. Reads the non-RLS
 * patient_appointment_slots index (no tenant scope) so a conflict at ANOTHER
 * clinic is detected without revealing which clinic. Per person, not per phone:
 * two dependents may hold the same time; one person may not be in two places.
 */
export async function patientHasOverlap(tx: DbTransaction, patientId: string, startsAt: Date, endsAt: Date) {
  const rows = await tx
    .select({ appointmentId: patientAppointmentSlots.appointmentId })
    .from(patientAppointmentSlots)
    .where(
      and(
        eq(patientAppointmentSlots.patientId, patientId),
        eq(patientAppointmentSlots.status, "active"),
        lt(patientAppointmentSlots.startsAt, endsAt),
        gt(patientAppointmentSlots.endsAt, startsAt),
      ),
    )
    .limit(1);

  return rows.length > 0;
}
