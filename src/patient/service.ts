import { desc, eq, sql } from "drizzle-orm";

import type { Db } from "../db/client.js";
import type { Env } from "../config/env.js";
import { appointmentManageTokens, patientErasureRequests, patients } from "../db/schema.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";
import { generateOpaqueToken } from "../booking/tokens.js";

const MANAGE_TOKEN_DAYS = 30;

/**
 * Flow 4 patient self-service (cross-clinic).
 *
 * Identity: a logged-in patient is a `users` row; the people they manage are
 * `patients` rows — themselves (patients.primary_user_id = userId) plus any
 * dependents (dependents.guardian_user_id = userId). `patients`/`dependents`/
 * `patient_phones` are GLOBAL (no tenant RLS), so the app reads them directly.
 *
 * Per-clinic data (`patient_clinic_profiles`) and `appointments` are tenant-RLS.
 * To aggregate them ACROSS clinics for one patient WITHOUT leaking clinics to
 * each other, we read through two `SECURITY DEFINER` functions (migration 0011)
 * scoped by the patient-id array — the capability is "these are MY patient ids".
 * Writes (privacy patch, clinic erasure) run inside `runWithTenant` so the
 * tenant-scoped rows pass RLS normally.
 */

type PatientIds = { selfPatientId: string | null; selfPatient: { id: string; displayName: string; dob: string | null; gender: string | null } | null; all: string[] };

async function loadPatientIds(tx: DbTransaction, userId: string): Promise<PatientIds> {
  const selfRows = await tx
    .select({ id: patients.id, displayName: patients.displayName, dob: patients.dateOfBirth, gender: patients.gender })
    .from(patients)
    .where(eq(patients.primaryUserId, userId))
    .orderBy(desc(patients.createdAt))
    .limit(1);
  const self = selfRows[0] ?? null;

  const depRows = await tx.execute(sql`SELECT patient_id FROM dependents WHERE guardian_user_id = ${userId}::uuid`);
  const depIds = (depRows as unknown as unknown as { rows: Array<{ patient_id: string }> }).rows.map((r) => r.patient_id);

  const all = [...(self ? [self.id] : []), ...depIds];
  return {
    selfPatientId: self?.id ?? null,
    selfPatient: self ? { id: self.id, displayName: self.displayName, dob: self.dob, gender: self.gender } : null,
    all,
  };
}

function idArray(ids: string[]) {
  return sql`ARRAY[${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[]`;
}

export async function getPatientProfile(db: Db, userId: string) {
  return db.transaction(async (tx) => {
    const ids = await loadPatientIds(tx, userId);

    const depRows = await tx.execute(sql`
      SELECT p.id, p.display_name, p.date_of_birth
      FROM dependents d JOIN patients p ON p.id = d.patient_id
      WHERE d.guardian_user_id = ${userId}::uuid
      ORDER BY p.created_at
    `);
    const dependentsList = (depRows as unknown as { rows: Array<{ id: string; display_name: string; date_of_birth: string | null }> }).rows.map((r) => ({
      id: r.id,
      name: r.display_name,
      dob: r.date_of_birth,
    }));

    if (ids.all.length === 0) {
      return {
        patient: { id: ids.selfPatientId ?? "", display_name: ids.selfPatient?.displayName ?? "", dob: ids.selfPatient?.dob ?? null, gender: ids.selfPatient?.gender ?? null },
        upcoming: [],
        past: [],
        dependents: dependentsList,
        clinics: [],
        waitlists: [],
      };
    }

    const clinicsRes = await tx.execute(sql`SELECT * FROM fn_patient_clinics(${idArray(ids.all)})`);
    const clinics = (clinicsRes as unknown as { rows: Array<{ tenant_id: string; clinic_slug: string; clinic_name: string; reminders_enabled: boolean; marketing_opt_in: boolean; erased_at: string | null }> }).rows.map((r) => ({
      tenant_id: r.tenant_id,
      clinic_slug: r.clinic_slug,
      clinic_name: r.clinic_name,
      reminders_enabled: r.reminders_enabled,
      marketing_opt_in: r.marketing_opt_in,
      erased: r.erased_at !== null,
    }));

    const apptRes = await tx.execute(sql`SELECT * FROM fn_patient_appointments(${idArray(ids.all)})`);
    const appts = (apptRes as unknown as {
      rows: Array<{
        appointment_id: string;
        clinic_slug: string;
        clinic_name: string;
        doctor_name: string | null;
        doctor_slug: string | null;
        service_name: string | null;
        branch_name: string | null;
        starts_at: string;
        ends_at: string;
        state: string;
        ticket_number: number | null;
        price_snapshot_egp: number | null;
        review_id: string | null;
        review_doctor_rating: number | null;
        review_clinic_rating: number | null;
        review_doctor_body: string | null;
        review_clinic_body: string | null;
        review_edit_until: string | null;
      }>;
    }).rows;

    const now = Date.now();
    const ACTIVE = new Set(["Confirmed", "CheckedIn"]);
    const toVisit = (r: (typeof appts)[number]) => ({
      appointment_id: r.appointment_id,
      clinic_slug: r.clinic_slug,
      clinic_name: r.clinic_name,
      doctor_name: r.doctor_name ?? "",
      // 3-tap "book again" pins the doctor at funnel entry.
      doctor_slug: r.doctor_slug,
      service_name: r.service_name,
      branch_name: r.branch_name,
      starts_at: new Date(r.starts_at).toISOString(),
      state: r.state,
      ticket_number: r.ticket_number,
      // Raw manage tokens are NOT recoverable from their hash and are never
      // returned here; the logged-in patient mints a fresh authenticated manage
      // link by appointment_id (POST /patient/appointments/{id}/manage-link).
      price_snapshot_egp: r.price_snapshot_egp,
      // Doctor "instructions for patient" are written during the consultation
      // (Flow 5) — there is no such field yet, so null (the UI shows its empty
      // state). Not faked.
      instructions: null as string | null,
      review:
        r.review_id !== null
          ? {
              review_id: r.review_id,
              doctor_rating: r.review_doctor_rating,
              clinic_rating: r.review_clinic_rating,
              doctor_body: r.review_doctor_body,
              clinic_body: r.review_clinic_body,
              editable: r.review_edit_until !== null && new Date(r.review_edit_until).getTime() > now,
            }
          : null,
    });

    const upcoming = appts.filter((r) => ACTIVE.has(r.state) && new Date(r.starts_at).getTime() >= now).map(toVisit);
    const past = appts.filter((r) => !(ACTIVE.has(r.state) && new Date(r.starts_at).getTime() >= now)).map(toVisit);

    const wlRes = await tx.execute(sql`SELECT * FROM fn_patient_waitlists(${idArray(ids.all)})`);
    const waitlists = (wlRes as unknown as {
      rows: Array<{ waitlist_id: string; clinic_name: string; doctor_name: string | null; preferred_date: string; position: number | null; status: string }>;
    }).rows.map((r) => ({
      waitlist_id: r.waitlist_id,
      clinic_name: r.clinic_name,
      doctor_name: r.doctor_name ?? "",
      preferred_date: r.preferred_date,
      position: r.position,
      status: r.status,
    }));

    return {
      patient: { id: ids.selfPatientId ?? "", display_name: ids.selfPatient?.displayName ?? "", dob: ids.selfPatient?.dob ?? null, gender: ids.selfPatient?.gender ?? null },
      upcoming,
      past,
      dependents: dependentsList,
      clinics,
      waitlists,
    };
  });
}

/**
 * Mint a fresh authenticated manage link for an appointment the logged-in
 * patient owns. Raw manage tokens can't be recovered from their hash, so the
 * profile never returns them; instead the patient (proven owner via their
 * patient-id array) gets a newly generated opaque token here. The original
 * booking-confirmation link keeps working — `appointment_manage_tokens` allows
 * more than one live token per appointment.
 */
export async function mintManageToken(db: Db, env: Env, userId: string, appointmentId: string): Promise<string> {
  const ids = await patientIdsForUserViaDb(db, userId);
  if (ids.all.length === 0) {
    throw new ApiError(404, "not_found", "No patient profile found");
  }

  return db.transaction(async (tx) => {
    const res = await tx.execute(
      sql`SELECT tenant_id, ends_at FROM fn_patient_appointments(${idArray(ids.all)}) WHERE appointment_id = ${appointmentId}::uuid`,
    );
    const row = (res as unknown as { rows: Array<{ tenant_id: string; ends_at: string }> }).rows[0];
    if (!row) {
      throw new ApiError(404, "not_found", "Appointment not found");
    }

    const { raw, hash } = generateOpaqueToken(env.JWT_SECRET);
    const expiresAt = new Date(new Date(row.ends_at).getTime() + MANAGE_TOKEN_DAYS * 24 * 60 * 60_000);

    await runWithTenant(db, row.tenant_id, async (innerTx) => {
      await innerTx.insert(appointmentManageTokens).values({
        tenantId: row.tenant_id,
        appointmentId,
        tokenHash: hash,
        expiresAt,
      });
    });

    return raw;
  });
}

/**
 * Leave an active/offered waiting-list entry the logged-in patient owns
 * (PRF-02 "leave anytime"). Ownership via the patient-id array; the entry's
 * tenant comes from the SECURITY DEFINER reader, then the write runs under RLS.
 */
export async function leaveWaitlist(db: Db, userId: string, waitlistId: string): Promise<void> {
  const ids = await patientIdsForUserViaDb(db, userId);
  if (ids.all.length === 0) {
    throw new ApiError(404, "not_found", "No patient profile found");
  }

  const res = await db.execute(
    sql`SELECT tenant_id, status FROM fn_patient_waitlists(${idArray(ids.all)}) WHERE waitlist_id = ${waitlistId}::uuid`,
  );
  const row = (res as unknown as { rows: Array<{ tenant_id: string; status: string }> }).rows[0];
  if (!row) {
    throw new ApiError(404, "not_found", "Waiting-list entry not found");
  }

  await runWithTenant(db, row.tenant_id, async (tx) => {
    // 'removed' is the same terminal status the decline-offer path uses for
    // "leave the waiting list" (keeps the status vocabulary consistent).
    await tx.execute(sql`
      UPDATE waitlist_entries
      SET status = 'removed', left_at = now()
      WHERE id = ${waitlistId}::uuid AND tenant_id = ${row.tenant_id}::uuid AND patient_id = ANY(${idArray(ids.all)}) AND status IN ('active','offered')
    `);
  });
}

export async function updatePatientDetails(db: Db, userId: string, input: { name?: string; dob?: string; gender?: string }) {
  await db.transaction(async (tx) => {
    const ids = await loadPatientIds(tx, userId);
    if (!ids.selfPatientId) {
      throw new ApiError(404, "not_found", "No patient profile to update yet");
    }
    await tx
      .update(patients)
      .set({
        ...(input.name !== undefined ? { displayName: input.name } : {}),
        ...(input.dob !== undefined ? { dateOfBirth: input.dob } : {}),
        ...(input.gender !== undefined ? { gender: input.gender } : {}),
        updatedAt: new Date(),
      })
      .where(eq(patients.id, ids.selfPatientId));
  });
}

export async function updatePatientPrivacy(
  db: Db,
  userId: string,
  tenantId: string,
  input: { remindersEnabled?: boolean; marketingOptIn?: boolean },
) {
  const ids = await patientIdsForUserViaDb(db, userId);
  if (ids.all.length === 0) {
    throw new ApiError(404, "not_found", "No patient profile found");
  }

  await runWithTenant(db, tenantId, async (tx) => {
    const updated = await tx.execute(sql`
      UPDATE patient_clinic_profiles
      SET reminders_enabled = COALESCE(${input.remindersEnabled ?? null}, reminders_enabled),
          marketing_opt_in = COALESCE(${input.marketingOptIn ?? null}, marketing_opt_in),
          updated_at = now()
      WHERE tenant_id = ${tenantId}::uuid AND patient_id = ANY(${idArray(ids.all)})
      RETURNING id
    `);
    if ((updated as unknown as { rows: unknown[] }).rows.length === 0) {
      throw new ApiError(404, "not_found", "No profile at this clinic");
    }
  });
}

export async function eraseFromClinic(db: Db, userId: string, tenantId: string): Promise<number> {
  const ids = await patientIdsForUserViaDb(db, userId);
  if (ids.all.length === 0) {
    throw new ApiError(404, "not_found", "No patient profile found");
  }

  return runWithTenant(db, tenantId, async (tx) => {
    // Future-booking block (this clinic only) — patient-touch C / PREVENT.
    const future = await tx.execute(sql`
      SELECT 1 FROM appointments
      WHERE tenant_id = ${tenantId}::uuid AND patient_id = ANY(${idArray(ids.all)})
        AND starts_at > now() AND state NOT IN ('CancelledByPatient','CancelledByClinic','NoShow','Rescheduled')
      LIMIT 1
    `);
    if ((future as unknown as { rows: unknown[] }).rows.length > 0) {
      throw new ApiError(409, "conflict", "Cancel your upcoming bookings at this clinic before erasing your data here.", [
        { field: "erasure", reason: "future_booking" },
      ]);
    }

    const erased = await tx.execute(sql`
      UPDATE patient_clinic_profiles
      SET erased_at = now(), marketing_opt_in = false, reminders_enabled = false, updated_at = now()
      WHERE tenant_id = ${tenantId}::uuid AND patient_id = ANY(${idArray(ids.all)}) AND erased_at IS NULL
      RETURNING id
    `);
    const count = (erased as unknown as { rows: unknown[] }).rows.length;
    await tx.insert(patientErasureRequests).values({ userId, tenantId, scope: "clinic", status: "completed", clinicsErased: count, completedAt: new Date() });
    return count;
  });
}

export async function eraseFromAllClinics(db: Db, userId: string): Promise<number> {
  const ids = await patientIdsForUserViaDb(db, userId);
  if (ids.all.length === 0) {
    throw new ApiError(404, "not_found", "No patient profile found");
  }

  // Future-booking block across ALL clinics — read the global, non-RLS slot index.
  const future = await db.execute(sql`
    SELECT 1 FROM patient_appointment_slots
    WHERE patient_id = ANY(${idArray(ids.all)}) AND status = 'active' AND starts_at > now()
    LIMIT 1
  `);
  if ((future as unknown as { rows: unknown[] }).rows.length > 0) {
    throw new ApiError(409, "conflict", "Cancel your upcoming bookings before erasing your data everywhere.", [
      { field: "erasure", reason: "future_booking" },
    ]);
  }

  // Anonymize the global patient rows in place (history is kept; reviews keep
  // their static 'Verified patient' label and are unaffected).
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      UPDATE patients
      SET is_anonymized = true, anonymous_label = 'Erased patient', display_name = 'Erased patient',
          date_of_birth = NULL, gender = NULL, updated_at = now()
      WHERE id = ANY(${idArray(ids.all)})
    `);
  });

  // Flag every clinic profile erased, each within its own tenant context.
  const clinicsRes = await db.execute(sql`SELECT tenant_id FROM fn_patient_clinics(${idArray(ids.all)})`);
  const tenantIds = [...new Set((clinicsRes as unknown as { rows: Array<{ tenant_id: string }> }).rows.map((r) => r.tenant_id))];
  for (const tenantId of tenantIds) {
    await runWithTenant(db, tenantId, async (tx) => {
      await tx.execute(sql`
        UPDATE patient_clinic_profiles
        SET erased_at = now(), marketing_opt_in = false, reminders_enabled = false, updated_at = now()
        WHERE tenant_id = ${tenantId}::uuid AND patient_id = ANY(${idArray(ids.all)})
      `);
    });
  }

  await db.insert(patientErasureRequests).values({ userId, scope: "all", status: "completed", clinicsErased: tenantIds.length, completedAt: new Date() });
  return tenantIds.length;
}

async function patientIdsForUserViaDb(db: Db, userId: string): Promise<PatientIds> {
  return db.transaction(async (tx) => loadPatientIds(tx, userId));
}
