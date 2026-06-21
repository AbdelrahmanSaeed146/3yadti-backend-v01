import { sql } from "drizzle-orm";

import { writeAuditLog } from "../audit/service.js";
import { hasPermission, requirePermission } from "../auth/permissions.js";
import { ownDoctorId } from "../bookings/service.js";
import type { Db } from "../db/client.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { getRequestContext } from "../http/middleware/request-context.js";
import { ApiError } from "../http/errors.js";

function currentRequestId() {
  return getRequestContext()?.requestId ?? "system";
}

/**
 * Flow 7 · Operator patient directory (PTS-01 / PTS-02).
 *
 * The roster + detail read from EXISTING tables — patients / patient_phones /
 * dependents are GLOBAL (no tenant RLS), the per-clinic boundary is
 * patient_clinic_profiles (tenant RLS). A patient "belongs to this clinic" iff a
 * patient_clinic_profiles row exists. Visit counts / history come from
 * appointments (price snapshots preserved). The two pens — internal notes
 * (patient never sees) and patient-facing instructions — live in patient_notes /
 * patient_instructions (migration 0021).
 *
 * Scoping (PERMISSIONS_SEED_CATALOG §3, Round-29): O/M/R see every clinic
 * patient; a DOCTOR sees only HER OWN patients (those with an appointment under
 * her at this clinic), phone included. Phone is gated by patient.view_phone.
 * Nothing here crosses the tenant wall — a patient's other-clinic life is never
 * visible, and an unknown / not-yours patient → 404 (never confirm existence).
 */

const PERM_VIEW = "patient.view";
const PERM_VIEW_PHONE = "patient.view_phone";
const PERM_NOTES_VIEW = "patient.notes.view";

export type PatientFlag = "optin" | "reminders_off" | "unverified" | "anonymized";

export type PatientListItem = {
  id: string;
  display_name: string;
  phone: string | null;
  visits: number;
  no_shows: number;
  last_visit: string | null;
  flags: PatientFlag[];
};

export type PatientVisit = {
  appointment_id: string;
  starts_at: string;
  state: string;
  doctor_name: string | null;
  service_name: string | null;
  branch_name: string | null;
  price_snapshot_egp: number | null;
  ticket_number: number | null;
};

export type PatientNote = {
  id: string;
  body: string;
  author_role: string | null;
  created_at: string;
};

export type PatientDetail = {
  id: string;
  display_name: string;
  dob: string | null;
  gender: string | null;
  phone: string | null;
  flags: PatientFlag[];
  visits: number;
  no_shows: number;
  last_visit: string | null;
  upcoming: { appointment_id: string; starts_at: string; doctor_name: string | null } | null;
  dependents: Array<{ id: string; name: string }>;
  history: PatientVisit[];
  notes: PatientNote[] | null;
  instructions: { body: string; updated_at: string } | null;
  can: { edit: boolean; change_phone: boolean; erase: boolean; notes_add: boolean; instructions_write: boolean };
};

type RowFlags = {
  is_anonymized: boolean;
  marketing_opt_in: boolean;
  reminders_enabled: boolean;
  erased_at: string | null;
  phone_verified_at: string | null;
};

function buildFlags(row: RowFlags): PatientFlag[] {
  const flags: PatientFlag[] = [];
  if (row.erased_at !== null || row.is_anonymized) flags.push("anonymized");
  if (row.marketing_opt_in) flags.push("optin");
  if (!row.reminders_enabled) flags.push("reminders_off");
  if (row.phone_verified_at === null) flags.push("unverified");
  return flags;
}

const onlyDigits = (s: string) => s.replace(/\D/g, "");

/* --------------------------------- roster -------------------------------- */

export async function listPatients(
  db: Db,
  userId: string,
  clinicId: string,
  search?: string,
): Promise<{ patients: PatientListItem[] }> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_VIEW);

  return runWithTenant(db, clinicId, async (tx) => {
    const includePhone = await hasPermission(tx, roleKey, PERM_VIEW_PHONE);
    const ownDoctor = roleKey === "doctor" ? await ownDoctorId(tx, clinicId, userId) : null;
    // A doctor with no doctor record yet sees nobody (never the whole clinic).
    if (roleKey === "doctor" && !ownDoctor) {
      return { patients: [] };
    }

    const term = (search ?? "").trim();
    const digits = onlyDigits(term);
    const nameLike = term ? `%${term}%` : null;
    const phoneLike = digits.length >= 3 ? `%${digits}%` : null;

    const doctorScope = ownDoctor
      ? sql`AND EXISTS (SELECT 1 FROM appointments a WHERE a.tenant_id = pcp.tenant_id AND a.patient_id = p.id AND a.doctor_id = ${ownDoctor}::uuid)`
      : sql``;
    const searchScope =
      nameLike && phoneLike
        ? sql`AND (p.display_name ILIKE ${nameLike} OR EXISTS (SELECT 1 FROM patient_phones pp WHERE pp.patient_id = p.id AND regexp_replace(pp.phone_e164, '\\D', '', 'g') LIKE ${phoneLike}))`
        : nameLike
          ? sql`AND p.display_name ILIKE ${nameLike}`
          : sql``;

    const result = await tx.execute(sql`
      SELECT
        p.id, p.display_name, p.date_of_birth, p.gender, p.is_anonymized,
        pcp.marketing_opt_in, pcp.reminders_enabled, pcp.erased_at,
        (SELECT pp.phone_e164 FROM patient_phones pp WHERE pp.patient_id = p.id ORDER BY pp.is_primary DESC, pp.created_at ASC LIMIT 1) AS phone,
        (SELECT pp.verified_at FROM patient_phones pp WHERE pp.patient_id = p.id ORDER BY pp.is_primary DESC, pp.created_at ASC LIMIT 1) AS phone_verified_at,
        (SELECT count(*) FROM appointments a WHERE a.tenant_id = pcp.tenant_id AND a.patient_id = p.id AND a.state = 'Seen') AS visits,
        (SELECT count(*) FROM appointments a WHERE a.tenant_id = pcp.tenant_id AND a.patient_id = p.id AND a.state = 'NoShow') AS no_shows,
        (SELECT max(a.starts_at) FROM appointments a WHERE a.tenant_id = pcp.tenant_id AND a.patient_id = p.id AND a.state = 'Seen') AS last_visit
      FROM patient_clinic_profiles pcp
      JOIN patients p ON p.id = pcp.patient_id
      WHERE pcp.tenant_id = ${clinicId}::uuid
      ${doctorScope}
      ${searchScope}
      ORDER BY last_visit DESC NULLS LAST, p.display_name ASC
      LIMIT 200
    `);

    const rows = (result as unknown as {
      rows: Array<
        RowFlags & {
          id: string;
          display_name: string;
          phone: string | null;
          visits: number | string;
          no_shows: number | string;
          last_visit: string | null;
        }
      >;
    }).rows;

    return {
      patients: rows.map((r) => {
        // Per-clinic erasure (erased_at) OR global anonymise (is_anonymized) both
        // render an anonymous shell here.
        const anon = r.erased_at !== null || r.is_anonymized;
        return {
          id: r.id,
          display_name: anon ? "Erased patient" : r.display_name,
          phone: includePhone && !anon ? r.phone : null,
          visits: Number(r.visits),
          no_shows: Number(r.no_shows),
          last_visit: r.last_visit ? new Date(r.last_visit).toISOString() : null,
          flags: buildFlags(r),
        };
      }),
    };
  });
}

/* --------------------------------- detail -------------------------------- */

export async function getPatient(db: Db, userId: string, clinicId: string, patientId: string): Promise<PatientDetail> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_VIEW);

  return runWithTenant(db, clinicId, async (tx) => {
    const includePhone = await hasPermission(tx, roleKey, PERM_VIEW_PHONE);
    const canNotesView = await hasPermission(tx, roleKey, PERM_NOTES_VIEW);
    const ownDoctor = roleKey === "doctor" ? await ownDoctorId(tx, clinicId, userId) : null;
    if (roleKey === "doctor" && !ownDoctor) {
      throw new ApiError(404, "not_found", "Patient not found");
    }

    const headRows = (
      await tx.execute(sql`
        SELECT
          p.id, p.display_name, p.date_of_birth, p.gender, p.is_anonymized, p.primary_user_id,
          pcp.marketing_opt_in, pcp.reminders_enabled, pcp.erased_at,
          (SELECT pp.phone_e164 FROM patient_phones pp WHERE pp.patient_id = p.id ORDER BY pp.is_primary DESC, pp.created_at ASC LIMIT 1) AS phone,
          (SELECT pp.verified_at FROM patient_phones pp WHERE pp.patient_id = p.id ORDER BY pp.is_primary DESC, pp.created_at ASC LIMIT 1) AS phone_verified_at
        FROM patient_clinic_profiles pcp
        JOIN patients p ON p.id = pcp.patient_id
        WHERE pcp.tenant_id = ${clinicId}::uuid AND p.id = ${patientId}::uuid
        LIMIT 1
      `)
    ).rows as unknown as Array<
      RowFlags & { id: string; display_name: string; date_of_birth: string | null; gender: string | null; primary_user_id: string | null; phone: string | null }
    >;
    const head = headRows[0];
    if (!head) {
      throw new ApiError(404, "not_found", "Patient not found");
    }

    // Doctor own-scope: only her own patients (an appointment under her here).
    if (ownDoctor) {
      const owned = (
        await tx.execute(sql`
          SELECT 1 FROM appointments a
          WHERE a.tenant_id = ${clinicId}::uuid AND a.patient_id = ${patientId}::uuid AND a.doctor_id = ${ownDoctor}::uuid
          LIMIT 1
        `)
      ).rows as unknown as unknown[];
      if (owned.length === 0) {
        throw new ApiError(404, "not_found", "Patient not found");
      }
    }

    const anon = head.is_anonymized || head.erased_at !== null;

    const apptRows = (
      await tx.execute(sql`
        SELECT a.id, a.starts_at, a.state, a.price_snapshot_egp, a.ticket_number,
               d.display_name AS doctor_name, s.name AS service_name, b.name AS branch_name
        FROM appointments a
        LEFT JOIN doctors d ON d.id = a.doctor_id
        LEFT JOIN services s ON s.id = a.service_id
        LEFT JOIN branches b ON b.id = a.branch_id
        WHERE a.tenant_id = ${clinicId}::uuid AND a.patient_id = ${patientId}::uuid
        ${ownDoctor ? sql`AND a.doctor_id = ${ownDoctor}::uuid` : sql``}
        ORDER BY a.starts_at DESC
        LIMIT 200
      `)
    ).rows as unknown as Array<{
      id: string;
      starts_at: string;
      state: string;
      price_snapshot_egp: number | null;
      ticket_number: number | null;
      doctor_name: string | null;
      service_name: string | null;
      branch_name: string | null;
    }>;

    const now = Date.now();
    const ACTIVE = new Set(["Confirmed", "Reminded", "AwaitingConfirm", "CheckedIn"]);
    const SEEN = "Seen";
    let visits = 0;
    let noShows = 0;
    let lastVisit: string | null = null;
    let upcoming: PatientDetail["upcoming"] = null;
    const history: PatientVisit[] = [];

    // apptRows is newest-first; upcoming = the soonest active future one.
    const futureActive = apptRows
      .filter((r) => ACTIVE.has(r.state) && new Date(r.starts_at).getTime() >= now)
      .sort((a, b) => new Date(a.starts_at).getTime() - new Date(b.starts_at).getTime());
    if (futureActive[0]) {
      upcoming = {
        appointment_id: futureActive[0].id,
        starts_at: new Date(futureActive[0].starts_at).toISOString(),
        doctor_name: futureActive[0].doctor_name,
      };
    }

    for (const r of apptRows) {
      if (r.state === SEEN) {
        visits += 1;
        if (!lastVisit || new Date(r.starts_at) > new Date(lastVisit)) lastVisit = r.starts_at;
      }
      if (r.state === "NoShow") noShows += 1;
      history.push({
        appointment_id: r.id,
        starts_at: new Date(r.starts_at).toISOString(),
        state: r.state,
        doctor_name: r.doctor_name,
        service_name: r.service_name,
        branch_name: r.branch_name,
        price_snapshot_egp: r.price_snapshot_egp,
        ticket_number: r.ticket_number,
      });
    }

    // Dependents = other patients under this patient's guardian user.
    let dependentsList: Array<{ id: string; name: string }> = [];
    if (head.primary_user_id) {
      const depRows = (
        await tx.execute(sql`
          SELECT p.id, p.display_name
          FROM dependents d JOIN patients p ON p.id = d.patient_id
          WHERE d.guardian_user_id = ${head.primary_user_id}::uuid AND p.id <> ${patientId}::uuid
          ORDER BY p.created_at ASC
        `)
      ).rows as unknown as Array<{ id: string; display_name: string }>;
      dependentsList = depRows.map((r) => ({ id: r.id, name: r.display_name }));
    }

    let notes: PatientNote[] | null = null;
    if (canNotesView) {
      const noteRows = (
        await tx.execute(sql`
          SELECT id, body, author_role, created_at FROM patient_notes
          WHERE tenant_id = ${clinicId}::uuid AND patient_id = ${patientId}::uuid
          ORDER BY created_at DESC LIMIT 200
        `)
      ).rows as unknown as Array<{ id: string; body: string; author_role: string | null; created_at: string }>;
      notes = noteRows.map((r) => ({ id: r.id, body: r.body, author_role: r.author_role, created_at: new Date(r.created_at).toISOString() }));
    }

    const instrRows = (
      await tx.execute(sql`
        SELECT body, updated_at FROM patient_instructions
        WHERE tenant_id = ${clinicId}::uuid AND patient_id = ${patientId}::uuid LIMIT 1
      `)
    ).rows as unknown as Array<{ body: string; updated_at: string }>;
    const instructions = instrRows[0] ? { body: instrRows[0].body, updated_at: new Date(instrRows[0].updated_at).toISOString() } : null;

    const [canEdit, canPhone, canErase, canNotesAdd, canInstr] = await Promise.all([
      hasPermission(tx, roleKey, "patient.edit"),
      hasPermission(tx, roleKey, "patient.change_phone"),
      hasPermission(tx, roleKey, "patient.erase"),
      hasPermission(tx, roleKey, "patient.notes.add"),
      hasPermission(tx, roleKey, "patient.instructions.write"),
    ]);

    return {
      id: head.id,
      display_name: anon ? "Erased patient" : head.display_name,
      dob: anon ? null : head.date_of_birth,
      gender: anon ? null : head.gender,
      phone: includePhone && !anon ? head.phone : null,
      flags: buildFlags(head),
      visits,
      no_shows: noShows,
      last_visit: lastVisit ? new Date(lastVisit).toISOString() : null,
      upcoming,
      dependents: dependentsList,
      history,
      notes,
      instructions,
      can: { edit: canEdit, change_phone: canPhone, erase: canErase, notes_add: canNotesAdd, instructions_write: canInstr },
    };
  });
}

/* --------------------------- shared helper (S1) --------------------------- */

/** Resolve + own-scope check for a patient at this clinic; throws 404 if not. */
export async function assertPatientVisible(
  tx: DbTransaction,
  clinicId: string,
  patientId: string,
  ownDoctor: string | null,
): Promise<void> {
  const rows = (
    await tx.execute(sql`
      SELECT 1 FROM patient_clinic_profiles WHERE tenant_id = ${clinicId}::uuid AND patient_id = ${patientId}::uuid LIMIT 1
    `)
  ).rows as unknown as unknown[];
  if (rows.length === 0) {
    throw new ApiError(404, "not_found", "Patient not found");
  }
  if (ownDoctor) {
    const owned = (
      await tx.execute(sql`
        SELECT 1 FROM appointments a
        WHERE a.tenant_id = ${clinicId}::uuid AND a.patient_id = ${patientId}::uuid AND a.doctor_id = ${ownDoctor}::uuid LIMIT 1
      `)
    ).rows as unknown as unknown[];
    if (owned.length === 0) {
      throw new ApiError(404, "not_found", "Patient not found");
    }
  }
}

/* ------------------------------ S2: mutations ----------------------------- */

/**
 * Fix a patient's name / details — PTS-05, the **silent Category A** edit
 * (journeys §P1.18). `patient.edit` is O/M/R only, so a doctor 403s at the gate;
 * no own-scope branch is needed. The patient row is GLOBAL — a name fix is the
 * person's real name across clinics. No patient message ever fires.
 */
export async function updatePatientDetails(
  db: Db,
  userId: string,
  clinicId: string,
  patientId: string,
  input: { name?: string | undefined; dob?: string | null | undefined; gender?: string | null | undefined },
): Promise<{ ok: true }> {
  await requirePermission(db, userId, clinicId, "patient.edit");

  return runWithTenant(db, clinicId, async (tx) => {
    await assertPatientVisible(tx, clinicId, patientId, null);
    await tx.execute(sql`
      UPDATE patients SET
        display_name = COALESCE(${input.name ?? null}, display_name),
        date_of_birth = COALESCE(${input.dob ?? null}, date_of_birth),
        gender = COALESCE(${input.gender ?? null}, gender),
        updated_at = now()
      WHERE id = ${patientId}::uuid
    `);
    await writeAuditLog(tx, {
      action: "patient.edit",
      targetType: "patient",
      targetId: patientId,
      tenantId: clinicId,
      actorUserId: userId,
      requestId: currentRequestId(),
      metadata: { category: "A_silent", fields: Object.keys(input).filter((k) => (input as Record<string, unknown>)[k] !== undefined) },
    });
    return { ok: true };
  });
}

/**
 * Add an internal clinic note (PTS-02). `patient.notes.add` is held by ALL roles;
 * a doctor is own-scoped (her own patients only). The patient NEVER sees these.
 */
export async function addPatientNote(
  db: Db,
  userId: string,
  clinicId: string,
  patientId: string,
  body: string,
): Promise<PatientNote> {
  const { roleKey } = await requirePermission(db, userId, clinicId, "patient.notes.add");
  const text = body.trim();
  if (!text) {
    throw new ApiError(422, "validation_error", "Note cannot be empty", [{ field: "body", reason: "required" }]);
  }

  return runWithTenant(db, clinicId, async (tx) => {
    const ownDoctor = roleKey === "doctor" ? await ownDoctorId(tx, clinicId, userId) : null;
    if (roleKey === "doctor" && !ownDoctor) {
      throw new ApiError(404, "not_found", "Patient not found");
    }
    await assertPatientVisible(tx, clinicId, patientId, ownDoctor);

    const rows = (
      await tx.execute(sql`
        INSERT INTO patient_notes (tenant_id, patient_id, body, author_user_id, author_role)
        VALUES (${clinicId}::uuid, ${patientId}::uuid, ${text}, ${userId}::uuid, ${roleKey})
        RETURNING id, body, author_role, created_at
      `)
    ).rows as unknown as Array<{ id: string; body: string; author_role: string | null; created_at: string }>;

    await writeAuditLog(tx, {
      action: "patient.note.add",
      targetType: "patient",
      targetId: patientId,
      tenantId: clinicId,
      actorUserId: userId,
      requestId: currentRequestId(),
      metadata: { note_id: rows[0]!.id },
    });

    const r = rows[0]!;
    return { id: r.id, body: r.body, author_role: r.author_role, created_at: new Date(r.created_at).toISOString() };
  });
}

/**
 * Write the patient-facing instructions field (PTS-02). `patient.instructions.write`
 * is OWNER or own-DOCTOR only (manager/reception 403 at the gate). A single
 * current instruction per (tenant, patient) — upserted. Patient-VISIBLE (shows on
 * the patient's profile) but no push message fires here.
 */
export async function setPatientInstructions(
  db: Db,
  userId: string,
  clinicId: string,
  patientId: string,
  body: string,
): Promise<{ body: string; updated_at: string }> {
  const { roleKey } = await requirePermission(db, userId, clinicId, "patient.instructions.write");
  const text = body.trim();
  if (!text) {
    throw new ApiError(422, "validation_error", "Instructions cannot be empty", [{ field: "body", reason: "required" }]);
  }

  return runWithTenant(db, clinicId, async (tx) => {
    const ownDoctor = roleKey === "doctor" ? await ownDoctorId(tx, clinicId, userId) : null;
    if (roleKey === "doctor" && !ownDoctor) {
      throw new ApiError(404, "not_found", "Patient not found");
    }
    await assertPatientVisible(tx, clinicId, patientId, ownDoctor);

    const rows = (
      await tx.execute(sql`
        INSERT INTO patient_instructions (tenant_id, patient_id, body, author_user_id, author_doctor_id)
        VALUES (${clinicId}::uuid, ${patientId}::uuid, ${text}, ${userId}::uuid, ${ownDoctor})
        ON CONFLICT (tenant_id, patient_id) DO UPDATE
          SET body = EXCLUDED.body, author_user_id = EXCLUDED.author_user_id, author_doctor_id = EXCLUDED.author_doctor_id, updated_at = now()
        RETURNING body, updated_at
      `)
    ).rows as unknown as Array<{ body: string; updated_at: string }>;

    await writeAuditLog(tx, {
      action: "patient.instructions.write",
      targetType: "patient",
      targetId: patientId,
      tenantId: clinicId,
      actorUserId: userId,
      requestId: currentRequestId(),
      metadata: { patient_visible: true },
    });

    const r = rows[0]!;
    return { body: r.body, updated_at: new Date(r.updated_at).toISOString() };
  });
}
