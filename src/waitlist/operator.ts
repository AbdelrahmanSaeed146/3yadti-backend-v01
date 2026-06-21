import { sql } from "drizzle-orm";

import { writeAuditLog } from "../audit/service.js";
import { requirePermission } from "../auth/permissions.js";
import { resolveEntitlements } from "../billing/entitlements.js";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";
import { getRequestContext } from "../http/middleware/request-context.js";
import { resolveManualBookingPatient } from "../patients/service.js";
import { normalizePhoneToE164 } from "../auth/phone.js";

/**
 * Flow 7 · S4 — operator waitlist management (PTS-03, Pro+).
 *
 * Staff only ADD (a caller, by phone, at the END of the FIFO queue) and REMOVE
 * (a still-waiting entry). The refill machinery is 100% SYSTEM-driven (the
 * src/waitlist/offer.ts loop fires an offer to #1 when a slot frees, 30-min claim,
 * rolls forward) — there is NO manual offer trigger here, and no one can jump the
 * line. A confirmed booking is never displaced; the list only eats freed slots.
 *
 * Rules: strict FIFO per doctor per day; one active entry per person per
 * doctor+day (the uq_waitlist_entries_one_active partial unique → 409). An entry
 * with a LIVE offer (status 'offered') cannot be removed (the offer owns it).
 * Add + remove are patient-touch Category A (silent — no message, no credit).
 *
 * `waitlist.manage` is O/M/R (doctors 403 at the gate); the feature is gated to
 * Pro+ via the clinic's entitlements (402 otherwise).
 */

const reqId = () => getRequestContext()?.requestId ?? "system";

export type WaitlistRow = {
  id: string;
  position: number;
  patient_id: string;
  patient_name: string;
  source: "patient_online" | "operator_phone" | string;
  status: "active" | "offered" | string;
  added_at: string;
  offer_expires_at: string | null;
};

function rows(result: unknown): Record<string, unknown>[] {
  return (result as { rows?: Record<string, unknown>[] }).rows ?? [];
}

/** Tenant timezone + package, read inside the tenant transaction. */
async function tenantMeta(tx: DbTransaction, clinicId: string): Promise<{ timezone: string; packageKey: string }> {
  const r = await tx.execute(sql`SELECT timezone, package_key FROM tenants WHERE id = ${clinicId}::uuid LIMIT 1`);
  const row = rows(r)[0] as { timezone?: string; package_key?: string } | undefined;
  if (!row) throw new ApiError(404, "not_found", "Clinic not found");
  return { timezone: row.timezone ?? "Africa/Cairo", packageKey: row.package_key ?? "free" };
}

async function assertDoctorInClinic(tx: DbTransaction, clinicId: string, doctorId: string): Promise<void> {
  const r = await tx.execute(sql`SELECT 1 FROM doctors WHERE id = ${doctorId}::uuid AND tenant_id = ${clinicId}::uuid LIMIT 1`);
  if (rows(r).length === 0) throw new ApiError(404, "not_found", "Doctor not found at this clinic");
}

function assertWaitlistEntitlement(packageKey: string): void {
  if (!resolveEntitlements(packageKey).features.waitlist) {
    throw new ApiError(402, "package_required", "The waiting list is available on Pro and above.", [
      { field: "waitlist", reason: "package_required:pro" },
    ]);
  }
}

/* --------------------------------- list ---------------------------------- */

export async function listWaitlist(
  db: Db,
  userId: string,
  clinicId: string,
  doctorId: string,
  date?: string,
): Promise<{ doctor_id: string; date: string; entries: WaitlistRow[] }> {
  await requirePermission(db, userId, clinicId, "waitlist.manage");

  return runWithTenant(db, clinicId, async (tx) => {
    const { timezone } = await tenantMeta(tx, clinicId);
    await assertDoctorInClinic(tx, clinicId, doctorId);

    // Default to the clinic-local current date (the offer loop uses the same notion).
    const day =
      date ??
      ((rows(await tx.execute(sql`SELECT (now() AT TIME ZONE ${timezone})::date::text AS d`))[0] as { d: string }).d);

    // FIFO order by joined_at; position is the 1-based rank among the live
    // (active|offered) entries. The live offer's expiry drives "N min left".
    const result = await tx.execute(sql`
      SELECT
        w.id, w.patient_id, w.source, w.status, w.joined_at,
        p.display_name,
        row_number() OVER (ORDER BY w.joined_at ASC, w.created_at ASC)::int AS position,
        o.expires_at AS offer_expires_at
      FROM waitlist_entries w
      JOIN patients p ON p.id = w.patient_id
      LEFT JOIN LATERAL (
        SELECT expires_at FROM waitlist_offers wo
        WHERE wo.waitlist_entry_id = w.id AND wo.status = 'pending' AND wo.expires_at > now()
        ORDER BY wo.expires_at DESC LIMIT 1
      ) o ON true
      WHERE w.tenant_id = ${clinicId}::uuid
        AND w.doctor_id = ${doctorId}::uuid
        AND w.preferred_date = ${day}::date
        AND w.status IN ('active', 'offered')
      ORDER BY w.joined_at ASC, w.created_at ASC
    `);

    const entries: WaitlistRow[] = rows(result).map((r) => ({
      id: r.id as string,
      position: Number(r.position),
      patient_id: r.patient_id as string,
      patient_name: (r.display_name as string) ?? "Patient",
      source: (r.source as string) ?? "patient_online",
      status: r.status as string,
      added_at: new Date(r.joined_at as string).toISOString(),
      offer_expires_at: r.offer_expires_at ? new Date(r.offer_expires_at as string).toISOString() : null,
    }));

    return { doctor_id: doctorId, date: day, entries };
  });
}

/* ---------------------------------- add ---------------------------------- */

export type AddWaitlistInput = {
  doctorId: string;
  phone: string;
  name: string;
  preferredDate?: string | undefined;
  serviceId?: string | null | undefined;
};

export async function addToWaitlist(
  db: Db,
  _env: Env,
  userId: string,
  clinicId: string,
  input: AddWaitlistInput,
): Promise<{ id: string; position: number; preferred_date: string }> {
  await requirePermission(db, userId, clinicId, "waitlist.manage");

  const phone = normalizePhoneToE164(input.phone);
  if (!phone) throw new ApiError(422, "validation_error", "Invalid phone number", [{ field: "phone", reason: "invalid" }]);
  const name = input.name.trim();
  if (!name) throw new ApiError(422, "validation_error", "A name is required", [{ field: "name", reason: "required" }]);

  return runWithTenant(db, clinicId, async (tx) => {
    const { timezone, packageKey } = await tenantMeta(tx, clinicId);
    assertWaitlistEntitlement(packageKey);
    await assertDoctorInClinic(tx, clinicId, input.doctorId);

    const day =
      input.preferredDate ??
      ((rows(await tx.execute(sql`SELECT (now() AT TIME ZONE ${timezone})::date::text AS d`))[0] as { d: string }).d);

    // Reception adds a caller — resolve/register the patient on this phone (a
    // brand-new number stays unverified per the §0 noise law), then append to the
    // FIFO end (joined_at = now). The partial unique guards one-active-per-day.
    const patient = await resolveManualBookingPatient(
      tx,
      clinicId,
      phone,
      { kind: "new", name, dependent: false },
      "waitlist_operator_add",
    );

    let entryId: string;
    try {
      const inserted = await tx.execute(sql`
        INSERT INTO waitlist_entries (tenant_id, doctor_id, service_id, patient_id, guardian_user_id, preferred_date, status, source)
        VALUES (${clinicId}::uuid, ${input.doctorId}::uuid, ${input.serviceId ?? null}, ${patient.patientId}::uuid,
                ${patient.guardianUserId}, ${day}::date, 'active', 'operator_phone')
        RETURNING id
      `);
      entryId = rows(inserted)[0]!.id as string;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ApiError(409, "conflict", "This patient is already on the waiting list for this doctor that day.", [
          { field: "waitlist", reason: "already_joined" },
        ]);
      }
      throw error;
    }

    const position = await fifoPosition(tx, clinicId, input.doctorId, day, entryId);

    await writeAuditLog(tx, {
      action: "waitlist.add",
      targetType: "waitlist_entry",
      targetId: entryId,
      tenantId: clinicId,
      actorUserId: userId,
      requestId: reqId(),
      metadata: { category: "A_silent", source: "operator_phone", doctor_id: input.doctorId, preferred_date: day },
    });

    return { id: entryId, position, preferred_date: day };
  });
}

/* -------------------------------- remove --------------------------------- */

export async function removeFromWaitlist(db: Db, userId: string, clinicId: string, entryId: string): Promise<{ removed: true }> {
  await requirePermission(db, userId, clinicId, "waitlist.manage");

  return runWithTenant(db, clinicId, async (tx) => {
    const found = await tx.execute(sql`
      SELECT status FROM waitlist_entries WHERE id = ${entryId}::uuid AND tenant_id = ${clinicId}::uuid LIMIT 1
    `);
    const entry = rows(found)[0] as { status: string } | undefined;
    if (!entry || !["active", "offered"].includes(entry.status)) {
      // Unknown / already-terminal entry → 404 (never confirm cross-tenant rows).
      throw new ApiError(404, "not_found", "Waiting-list entry not found");
    }
    if (entry.status === "offered") {
      // A live offer owns the entry — you can't pull someone mid-offer (PTS-03).
      throw new ApiError(409, "conflict", "This person has a live offer — wait for it to resolve before removing them.", [
        { field: "waitlist", reason: "offer_live" },
      ]);
    }

    await tx.execute(sql`
      UPDATE waitlist_entries SET status = 'removed', left_at = now()
      WHERE id = ${entryId}::uuid AND tenant_id = ${clinicId}::uuid AND status = 'active'
    `);

    await writeAuditLog(tx, {
      action: "waitlist.remove",
      targetType: "waitlist_entry",
      targetId: entryId,
      tenantId: clinicId,
      actorUserId: userId,
      requestId: reqId(),
      metadata: { category: "A_silent" },
    });

    return { removed: true as const };
  });
}

/* -------------------------------- helpers -------------------------------- */

async function fifoPosition(tx: DbTransaction, clinicId: string, doctorId: string, day: string, entryId: string): Promise<number> {
  const r = await tx.execute(sql`
    SELECT count(*)::int AS n FROM waitlist_entries w
    WHERE w.tenant_id = ${clinicId}::uuid AND w.doctor_id = ${doctorId}::uuid AND w.preferred_date = ${day}::date
      AND w.status IN ('active', 'offered')
      AND w.joined_at <= (SELECT joined_at FROM waitlist_entries WHERE id = ${entryId}::uuid)
  `);
  const row = rows(r)[0] as { n: number } | undefined;
  return row ? Number(row.n) : 1;
}

// Drizzle wraps the pg error — the SQLSTATE lives on error.cause (sometimes
// nested), so walk the chain like booking/service.ts does.
function isUniqueViolation(error: unknown): boolean {
  return pgErrorCode(error) === "23505";
}

function pgErrorCode(error: unknown, depth = 0): string | undefined {
  if (depth > 4 || typeof error !== "object" || error === null) return undefined;
  const record = error as Record<string, unknown>;
  if (typeof record.code === "string") return record.code;
  return pgErrorCode(record.cause, depth + 1);
}
