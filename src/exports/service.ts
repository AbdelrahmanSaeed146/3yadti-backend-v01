import { sql } from "drizzle-orm";

import { writeAuditLog } from "../audit/service.js";
import { requirePermission, withPermission } from "../auth/permissions.js";
import { requestHotActionOtp, verifyHotActionOtp } from "../auth/service.js";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import { notificationMessages } from "../db/schema.js";
import { getRequestContext } from "../http/middleware/request-context.js";
import { ApiError } from "../http/errors.js";

/* ============================================================
   Flow 9 · S5 — Full clinic data export (P1.9 / P1.40, SET-04).

   "His patients are his data — a fair exit is product law." The
   owner can export the full archive (patients, bookings, reviews,
   services) on ANY tier. The catch: it is a hot action —
     • owner-only (data.export_clinic, seeded owner-only in 0026),
     • OTP-gated (a fresh code to the owner's phone, the
       data_export hot action), then
     • audited (a tenant-scoped data.export row), and
     • the founder is notified — "a churn signal worth a
       retention call."

   At MVP scale the archive is generated SYNCHRONOUSLY (no
   export_jobs table, mirroring reports' live CSV) as one
   self-contained JSON document. The founder notification rides the
   simulated ledger (category 'platform') — the founder admin
   surface (admin.rezrv.com) that would render it is not built yet,
   so the alert is RECORDED, like every other send in this build.
   ============================================================ */

const PERM_EXPORT = "data.export_clinic";
const FOUNDER_ALERT_RECIPIENT = "platform:founder";

function requestId(): string {
  return getRequestContext()?.requestId ?? "system";
}

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] }).rows ?? [];
}

export type ExportArchive = {
  meta: {
    format: "3yadti.clinic-export";
    version: 1;
    generated_at: string;
    clinic: { id: string; slug: string; name: string; package_key: string; timezone: string; locale: string; created_at: string };
    counts: { services: number; doctors: number; patients: number; bookings: number; reviews: number };
  };
  services: unknown[];
  doctors: unknown[];
  patients: unknown[];
  bookings: unknown[];
  reviews: unknown[];
};

export type ExportResult = {
  archive: ExportArchive;
  filename: string;
  counts: ExportArchive["meta"]["counts"];
};

/**
 * Issue a fresh hot-action OTP to the owner's phone for the export (P1.8 — every
 * time, no matter how recently they logged in). Owner-only (data.export_clinic).
 */
export async function requestExportOtp(db: Db, env: Env, userId: string, clinicId: string, phoneE164: string | null) {
  await requirePermission(db, userId, clinicId, PERM_EXPORT);
  if (!phoneE164) {
    throw new ApiError(409, "conflict", "No phone on this account to send the code to.");
  }
  return requestHotActionOtp(db, env, { phoneE164, action: "data_export" });
}

/**
 * Verify the fresh OTP, then assemble + return the full clinic archive. Records
 * the audit row and the founder notification inside the same transaction as the
 * read so the trail is atomic with the export.
 */
export async function generateClinicExport(
  db: Db,
  env: Env,
  account: { id: string; phoneE164: string | null },
  clinicId: string,
  otp: { challengeId: string; code: string },
): Promise<ExportResult> {
  await verifyHotActionOtp(db, env, { challengeId: otp.challengeId, code: otp.code, phoneE164: account.phoneE164 ?? "", action: "data_export" });

  return withPermission(db, account.id, clinicId, PERM_EXPORT, async (tx) => {
    const clinic = rowsOf<{
      id: string;
      slug: string;
      display_name: string;
      package_key: string;
      timezone: string;
      locale: string;
      created_at: string;
    }>(
      await tx.execute(sql`
        SELECT id, slug, display_name, package_key, timezone, locale, created_at
        FROM tenants WHERE id = ${clinicId}::uuid LIMIT 1
      `),
    )[0];
    if (!clinic) {
      throw new ApiError(404, "not_found", "Clinic not found");
    }

    const services = rowsOf<Record<string, unknown>>(
      await tx.execute(sql`
        SELECT id, name, duration_minutes, price_egp, status, created_at
        FROM services WHERE tenant_id = ${clinicId}::uuid
        ORDER BY created_at ASC
      `),
    );

    const doctors = rowsOf<Record<string, unknown>>(
      await tx.execute(sql`
        SELECT id, slug, display_name, specialty, bio, status, created_at
        FROM doctors WHERE tenant_id = ${clinicId}::uuid
        ORDER BY created_at ASC
      `),
    );

    // Patients of THIS clinic = those with a patient_clinic_profiles row. Phone is
    // the primary number (patient_phones is global; the proven roster subquery).
    const patients = rowsOf<Record<string, unknown>>(
      await tx.execute(sql`
        SELECT
          p.id AS patient_id,
          pcp.clinic_patient_number,
          p.display_name,
          p.date_of_birth,
          p.gender,
          p.is_anonymized,
          (SELECT pp.phone_e164 FROM patient_phones pp WHERE pp.patient_id = p.id ORDER BY pp.is_primary DESC, pp.created_at ASC LIMIT 1) AS phone,
          pcp.marketing_opt_in,
          pcp.reminders_enabled,
          pcp.follow_up_enabled,
          pcp.first_seen_at,
          pcp.last_seen_at,
          pcp.erased_at
        FROM patient_clinic_profiles pcp
        JOIN patients p ON p.id = pcp.patient_id
        WHERE pcp.tenant_id = ${clinicId}::uuid
        ORDER BY pcp.first_seen_at ASC
      `),
    );

    // Bookings with the price SNAPSHOT (history never rewrites) + the current
    // service/doctor name. The superseded leg of a reschedule is kept too — it is
    // genuine history the owner is entitled to.
    const bookings = rowsOf<Record<string, unknown>>(
      await tx.execute(sql`
        SELECT
          a.id,
          a.starts_at,
          a.ends_at,
          a.state,
          a.source,
          a.ticket_number,
          a.price_snapshot_egp,
          a.currency,
          s.name AS service_name,
          d.display_name AS doctor_name,
          p.display_name AS patient_name,
          a.created_at,
          a.cancelled_at
        FROM appointments a
        JOIN services s ON s.id = a.service_id
        JOIN doctors d ON d.id = a.doctor_id
        JOIN patients p ON p.id = a.patient_id
        WHERE a.tenant_id = ${clinicId}::uuid
        ORDER BY a.starts_at ASC
      `),
    );

    const reviews = rowsOf<Record<string, unknown>>(
      await tx.execute(sql`
        SELECT
          r.id,
          r.doctor_id,
          d.display_name AS doctor_name,
          r.patient_display_name,
          r.doctor_rating,
          r.clinic_rating,
          r.doctor_body,
          r.clinic_body,
          r.status,
          r.created_at
        FROM reviews r
        LEFT JOIN doctors d ON d.id = r.doctor_id
        WHERE r.tenant_id = ${clinicId}::uuid
        ORDER BY r.created_at ASC
      `),
    );

    const counts = {
      services: services.length,
      doctors: doctors.length,
      patients: patients.length,
      bookings: bookings.length,
      reviews: reviews.length,
    };

    const generatedAt = new Date().toISOString();
    const archive: ExportArchive = {
      meta: {
        format: "3yadti.clinic-export",
        version: 1,
        generated_at: generatedAt,
        clinic: {
          id: clinic.id,
          slug: clinic.slug,
          name: clinic.display_name,
          package_key: clinic.package_key,
          timezone: clinic.timezone,
          locale: clinic.locale,
          created_at: new Date(clinic.created_at).toISOString(),
        },
        counts,
      },
      services,
      doctors,
      patients,
      bookings,
      reviews,
    };

    // Audited — a tenant-scoped row the owner will see in his own audit log.
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: account.id,
      action: "data.export",
      targetType: "clinic",
      targetId: clinicId,
      requestId: requestId(),
      metadata: { counts },
    });

    // Founder notified — the churn signal. Simulated ledger row (the founder
    // admin surface that renders it is not built; recipient is a platform
    // sentinel, not a real phone).
    await tx.insert(notificationMessages).values({
      tenantId: clinicId,
      recipientPhone: FOUNDER_ALERT_RECIPIENT,
      thread: "platform_alert",
      templateKey: "platform.data_export",
      category: "platform",
      status: "queued",
      creditWeight: 0,
      creditCost: 0,
      payload: { clinic_slug: clinic.slug, exported_by: account.id, counts },
    });

    const filename = `3yadti-export-${clinic.slug}-${generatedAt.slice(0, 10)}.json`;
    return { archive, filename, counts };
  });
}
