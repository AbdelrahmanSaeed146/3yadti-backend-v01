import { sql } from "drizzle-orm";

import { requirePermission } from "../auth/permissions.js";
import { resolveEntitlements } from "../billing/entitlements.js";
import type { Db } from "../db/client.js";
import { runWithTenant, type DbTransaction } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";

/* ============================================================
   Flow 9 · S4 — Clinic reports (MNY-02). The seven reports, a
   date-range + per-doctor filter, on screen + CSV export.

   Gating (the spec, P1.15 + 02 line 122):
     • Pro and above only — a tier gate. Free/Starter get a
       403 `package_limit:reports` the UI maps to an upgrade.
     • reports.view (owner + manager) reads the seven; reception
       and doctors never see reports at all. reports.export
       (owner + manager) is the CSV boundary — a separate perm so
       a future custom role can view without exporting.

   We NEVER record payments, so report #4 (income) is an honest
   ESTIMATE: the sum of price SNAPSHOTS of completed (Seen) visits.

   Everything is computed live from existing data — no snapshot or
   job tables at MVP scale. Cross-branch comparison (Premium) lands
   with real multi-branch customers (deferred, per 02 line 122).
   ============================================================ */

const PERM_VIEW = "reports.view";
const PERM_EXPORT = "reports.export";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Active/superseded appointment.state sets, mirroring bookings/service.ts.
const SEEN = "Seen";
const NO_SHOW = "NoShow";
const CANCELLED = ["CancelledByPatient", "CancelledByClinic"];
const UPCOMING = ["Confirmed", "Reminded", "AwaitingConfirm", "CheckedIn", "InConsultation"];

export type ReportsFilters = { from?: string | undefined; to?: string | undefined; doctorId?: string | null | undefined };

export type CreditCategory = { category: string; weight: number; count: number; credits: number };

export type ReportsView = {
  range: { from: string; to: string };
  doctorId: string | null;
  doctors: Array<{ id: string; name: string }>;
  bookings: {
    total: number;
    bySource: { online: number; phone: number; walkin: number };
    byOutcome: { seen: number; noShow: number; cancelled: number; upcoming: number };
  };
  noShows: { noShows: number; cancellations: number; repeatNoShowPatients: number };
  patients: { active: number; newPatients: number; returning: number; optIns: number };
  income: { estimatedEgp: number; completedVisits: number };
  credits: { used: number; byCategory: CreditCategory[] };
  reviews: { count: number; avgDoctor: number | null; avgClinic: number | null; avgOverall: number | null };
  operations: {
    avgWaitMinutes: number | null;
    avgConsultationMinutes: number | null;
    delayBroadcasts: number;
    completedConsultations: number;
  };
};

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] }).rows ?? [];
}

const num = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const numOrNull = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

function assertDate(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (!DATE_RE.test(value)) {
    throw new ApiError(422, "validation_error", "A date must be YYYY-MM-DD", [{ field, reason: "invalid" }]);
  }
  return value;
}

/** Resolve the window (default: the current month, in clinic-local time) + assert from ≤ to. */
async function resolveWindow(tx: DbTransaction, timezone: string, filters: ReportsFilters): Promise<{ from: string; to: string }> {
  const from = assertDate(filters.from, "from");
  const to = assertDate(filters.to, "to");

  if (from && to) {
    if (from > to) {
      throw new ApiError(422, "validation_error", "`from` must not be after `to`", [{ field: "from", reason: "after_to" }]);
    }
    return { from, to };
  }

  // Default to the current calendar month, computed in the clinic's timezone so
  // "this month" matches what the operator sees on the wall clock.
  const result = await tx.execute(sql`
    SELECT
      to_char(date_trunc('month', now() AT TIME ZONE ${timezone}), 'YYYY-MM-DD') AS month_start,
      to_char((now() AT TIME ZONE ${timezone})::date, 'YYYY-MM-DD') AS today
  `);
  const defaults = rowsOf<{ month_start: string; today: string }>(result)[0];
  return { from: from ?? defaults?.month_start ?? to ?? "1970-01-01", to: to ?? defaults?.today ?? from ?? "1970-01-01" };
}

/**
 * Compute the seven reports for a window. `permKey` is the gate the caller needs
 * (`reports.view` for the screen, `reports.export` for the CSV) — both also pass
 * the Pro+ tier gate.
 */
async function computeReports(db: Db, userId: string, clinicId: string, filters: ReportsFilters, permKey: string): Promise<ReportsView> {
  await requirePermission(db, userId, clinicId, permKey);

  return runWithTenant(db, clinicId, async (tx) => {
    // Tenant timezone + tier gate in one read.
    const tenantRows = rowsOf<{ timezone: string; package_key: string | null }>(
      await tx.execute(sql`SELECT timezone, package_key FROM tenants WHERE id = ${clinicId}::uuid LIMIT 1`),
    );
    const tenant = tenantRows[0];
    if (!tenant) {
      throw new ApiError(404, "not_found", "Clinic not found");
    }
    const entitlements = resolveEntitlements(tenant.package_key);
    if (!entitlements.features.reports) {
      // A known-resource action denial gated by plan → 403 with the machine
      // reason the UI maps to an upgrade prompt (mirrors assertCanAddDoctor).
      throw new ApiError(403, "forbidden", `Reports are a Pro feature. Your ${entitlements.packageKey} plan does not include them.`, [
        { field: "reports", reason: "package_limit:reports" },
      ]);
    }

    const timezone = tenant.timezone;
    const { from, to } = await resolveWindow(tx, timezone, filters);
    const doctorId = filters.doctorId ?? null;

    // Re-used SQL fragments. `inWindow(col)` keys a timestamptz column to its
    // clinic-local calendar date inside [from, to]. The doctor filter is a plain
    // parameterized clause (route-level zod guarantees a uuid).
    const inWindow = (col: ReturnType<typeof sql>) => sql`(${col} AT TIME ZONE ${timezone})::date BETWEEN ${from}::date AND ${to}::date`;
    const apptDoctorFilter = doctorId ? sql`AND a.doctor_id = ${doctorId}::uuid` : sql``;

    // The active doctor roster — powers the filter dropdown (one call drives the page).
    const doctorRows = rowsOf<{ id: string; name: string }>(
      await tx.execute(sql`
        SELECT id, display_name AS name FROM doctors
        WHERE tenant_id = ${clinicId}::uuid AND status = 'active'
        ORDER BY display_name ASC
      `),
    );

    // Reports 1 + 2 (loss side) + 4 — one pass over appointments. The superseded
    // leg of a reschedule (state 'Rescheduled') is excluded so it isn't counted
    // as a booking.
    const bRow = rowsOf<Record<string, unknown>>(
      await tx.execute(sql`
        SELECT
          count(*) AS total,
          count(*) FILTER (WHERE a.source = 'patient_online') AS online,
          count(*) FILTER (WHERE a.source = 'operator_manual') AS phone,
          count(*) FILTER (WHERE a.source = 'walk_in') AS walkin,
          count(*) FILTER (WHERE a.state = ${SEEN}) AS seen,
          count(*) FILTER (WHERE a.state = ${NO_SHOW}) AS no_show,
          count(*) FILTER (WHERE a.state IN (${sql.join(CANCELLED.map((s) => sql`${s}`), sql`, `)})) AS cancelled,
          count(*) FILTER (WHERE a.state IN (${sql.join(UPCOMING.map((s) => sql`${s}`), sql`, `)})) AS upcoming,
          COALESCE(SUM(a.price_snapshot_egp) FILTER (WHERE a.state = ${SEEN}), 0) AS income_egp
        FROM appointments a
        WHERE a.tenant_id = ${clinicId}::uuid
          AND a.state <> 'Rescheduled'
          AND ${inWindow(sql`a.starts_at`)}
          ${apptDoctorFilter}
      `),
    )[0] ?? {};

    // Repeat no-show patients: a patient with ≥ 2 no-shows in the window.
    const repeatRow = rowsOf<{ repeat: unknown }>(
      await tx.execute(sql`
        SELECT count(*) AS repeat FROM (
          SELECT a.patient_id
          FROM appointments a
          WHERE a.tenant_id = ${clinicId}::uuid
            AND a.state = ${NO_SHOW}
            AND ${inWindow(sql`a.starts_at`)}
            ${apptDoctorFilter}
          GROUP BY a.patient_id
          HAVING count(*) >= 2
        ) t
      `),
    )[0];

    // Report 3 — patients active in the window (had an appointment), split new vs
    // returning by first contact with THIS clinic, plus marketing opt-ins.
    const pRow = rowsOf<Record<string, unknown>>(
      await tx.execute(sql`
        WITH active AS (
          SELECT DISTINCT a.patient_id
          FROM appointments a
          WHERE a.tenant_id = ${clinicId}::uuid
            AND a.state <> 'Rescheduled'
            AND ${inWindow(sql`a.starts_at`)}
            ${apptDoctorFilter}
        )
        SELECT
          count(*) AS active,
          count(*) FILTER (WHERE (pcp.first_seen_at AT TIME ZONE ${timezone})::date >= ${from}::date) AS new_patients,
          count(*) FILTER (WHERE pcp.first_seen_at IS NOT NULL AND (pcp.first_seen_at AT TIME ZONE ${timezone})::date < ${from}::date) AS returning,
          count(*) FILTER (WHERE pcp.marketing_opt_in) AS opt_ins
        FROM active
        LEFT JOIN patient_clinic_profiles pcp ON pcp.patient_id = active.patient_id AND pcp.tenant_id = ${clinicId}::uuid
      `),
    )[0] ?? {};

    // Report 5 — credit usage by message type (clinic-wide; messages are a clinic
    // resource, not doctor-scoped). Windowed by send-request time.
    const creditRows = rowsOf<Record<string, unknown>>(
      await tx.execute(sql`
        SELECT category, max(credit_weight) AS weight, count(*) AS count, COALESCE(SUM(credit_cost), 0) AS credits
        FROM notification_messages
        WHERE tenant_id = ${clinicId}::uuid
          AND ${inWindow(sql`created_at`)}
        GROUP BY category
        ORDER BY credits DESC, category ASC
      `),
    );
    const byCategory: CreditCategory[] = creditRows.map((r) => ({
      category: String(r.category),
      weight: num(r.weight),
      count: num(r.count),
      credits: num(r.credits),
    }));
    const creditsUsed = byCategory.reduce((sum, c) => sum + c.credits, 0);

    // Report 6 — reviews trend (published only), windowed by submission time.
    const rvRow = rowsOf<Record<string, unknown>>(
      await tx.execute(sql`
        SELECT
          count(*) AS count,
          ROUND(AVG(doctor_rating)::numeric, 1) AS avg_doctor,
          ROUND(AVG(clinic_rating)::numeric, 1) AS avg_clinic
        FROM reviews
        WHERE tenant_id = ${clinicId}::uuid
          AND status = 'published'
          AND ${inWindow(sql`created_at`)}
          ${doctorId ? sql`AND doctor_id = ${doctorId}::uuid` : sql``}
      `),
    )[0] ?? {};
    const avgDoctor = numOrNull(rvRow.avg_doctor);
    const avgClinic = numOrNull(rvRow.avg_clinic);
    const present = [avgDoctor, avgClinic].filter((v): v is number => v !== null);
    const avgOverall = present.length ? Math.round((present.reduce((a, b) => a + b, 0) / present.length) * 10) / 10 : null;

    // Report 7a — wait + consultation length from the queue (join appointments
    // for the doctor filter), windowed by check-in date.
    const opsRow = rowsOf<Record<string, unknown>>(
      await tx.execute(sql`
        SELECT
          ROUND((AVG(EXTRACT(EPOCH FROM (qe.called_at - qe.checked_in_at)) / 60.0)
            FILTER (WHERE qe.called_at IS NOT NULL))::numeric, 0) AS avg_wait,
          ROUND((AVG(EXTRACT(EPOCH FROM (qe.completed_at - qe.consultation_started_at)) / 60.0)
            FILTER (WHERE qe.completed_at IS NOT NULL AND qe.consultation_started_at IS NOT NULL))::numeric, 0) AS avg_consult,
          count(*) FILTER (WHERE qe.completed_at IS NOT NULL) AS completed
        FROM queue_entries qe
        JOIN appointments a ON a.id = qe.appointment_id
        WHERE qe.tenant_id = ${clinicId}::uuid
          AND ${inWindow(sql`qe.checked_in_at`)}
          ${apptDoctorFilter}
      `),
    )[0] ?? {};

    // Report 7b — delay broadcasts (the doctor's one money power), windowed by event time.
    const delayRow = rowsOf<{ count: unknown }>(
      await tx.execute(sql`
        SELECT count(*) AS count
        FROM queue_events qev
        ${doctorId ? sql`JOIN session_doctors sd ON sd.id = qev.session_doctor_id` : sql``}
        WHERE qev.tenant_id = ${clinicId}::uuid
          AND qev.event_type = 'delay_broadcast'
          AND ${inWindow(sql`qev.created_at`)}
          ${doctorId ? sql`AND sd.doctor_id = ${doctorId}::uuid` : sql``}
      `),
    )[0];

    return {
      range: { from, to },
      doctorId,
      doctors: doctorRows.map((d) => ({ id: d.id, name: d.name })),
      bookings: {
        total: num(bRow.total),
        bySource: { online: num(bRow.online), phone: num(bRow.phone), walkin: num(bRow.walkin) },
        byOutcome: { seen: num(bRow.seen), noShow: num(bRow.no_show), cancelled: num(bRow.cancelled), upcoming: num(bRow.upcoming) },
      },
      noShows: { noShows: num(bRow.no_show), cancellations: num(bRow.cancelled), repeatNoShowPatients: num(repeatRow?.repeat) },
      patients: { active: num(pRow.active), newPatients: num(pRow.new_patients), returning: num(pRow.returning), optIns: num(pRow.opt_ins) },
      income: { estimatedEgp: num(bRow.income_egp), completedVisits: num(bRow.seen) },
      credits: { used: creditsUsed, byCategory },
      reviews: { count: num(rvRow.count), avgDoctor, avgClinic, avgOverall },
      operations: {
        avgWaitMinutes: numOrNull(opsRow.avg_wait),
        avgConsultationMinutes: numOrNull(opsRow.avg_consult),
        delayBroadcasts: num(delayRow?.count),
        completedConsultations: num(opsRow.completed),
      },
    };
  });
}

/** The screen read — `reports.view` (owner + manager) + Pro+. */
export function getReports(db: Db, userId: string, clinicId: string, filters: ReportsFilters): Promise<ReportsView> {
  return computeReports(db, userId, clinicId, filters, PERM_VIEW);
}

/** The CSV export read — `reports.export` (owner + manager) + Pro+. */
export function getReportsForExport(db: Db, userId: string, clinicId: string, filters: ReportsFilters): Promise<ReportsView> {
  return computeReports(db, userId, clinicId, filters, PERM_EXPORT);
}

export function reportsResponse(view: ReportsView) {
  return {
    range: view.range,
    doctor_id: view.doctorId,
    doctors: view.doctors,
    bookings: {
      total: view.bookings.total,
      by_source: view.bookings.bySource,
      by_outcome: {
        seen: view.bookings.byOutcome.seen,
        no_show: view.bookings.byOutcome.noShow,
        cancelled: view.bookings.byOutcome.cancelled,
        upcoming: view.bookings.byOutcome.upcoming,
      },
    },
    no_shows: {
      no_shows: view.noShows.noShows,
      cancellations: view.noShows.cancellations,
      repeat_no_show_patients: view.noShows.repeatNoShowPatients,
    },
    patients: {
      active: view.patients.active,
      new: view.patients.newPatients,
      returning: view.patients.returning,
      opt_ins: view.patients.optIns,
    },
    income: { estimated_egp: view.income.estimatedEgp, completed_visits: view.income.completedVisits },
    credits: { used: view.credits.used, by_category: view.credits.byCategory },
    reviews: {
      count: view.reviews.count,
      avg_doctor: view.reviews.avgDoctor,
      avg_clinic: view.reviews.avgClinic,
      avg_overall: view.reviews.avgOverall,
    },
    operations: {
      avg_wait_minutes: view.operations.avgWaitMinutes,
      avg_consultation_minutes: view.operations.avgConsultationMinutes,
      delay_broadcasts: view.operations.delayBroadcasts,
      completed_consultations: view.operations.completedConsultations,
    },
  };
}

/**
 * Flat metric/value CSV of the seven reports — Excel-friendly (UTF-8 BOM so
 * Arabic renders). Built server-side so `reports.export` is a real boundary.
 */
export function reportsCsv(view: ReportsView, locale: "ar" | "en"): string {
  const ar = locale === "ar";
  const dash = "—";
  const fmt = (v: number | null) => (v === null ? dash : String(v));
  const L = (en: string, arLabel: string) => (ar ? arLabel : en);

  const rows: Array<[string, string | number]> = [
    [L("Metric", "المقياس"), L("Value", "القيمة")],
    [L("Range from", "من تاريخ"), view.range.from],
    [L("Range to", "إلى تاريخ"), view.range.to],
    [L("Total bookings", "إجمالي الحجوزات"), view.bookings.total],
    [L("Bookings — online", "حجوزات إلكترونية"), view.bookings.bySource.online],
    [L("Bookings — phone", "حجوزات هاتفية"), view.bookings.bySource.phone],
    [L("Bookings — walk-in", "حجوزات زيارة"), view.bookings.bySource.walkin],
    [L("Seen", "تمّت"), view.bookings.byOutcome.seen],
    [L("Upcoming", "قادمة"), view.bookings.byOutcome.upcoming],
    [L("No-shows", "عدم حضور"), view.noShows.noShows],
    [L("Cancellations", "إلغاءات"), view.noShows.cancellations],
    [L("Repeat no-show patients", "مرضى متكرّرو الغياب"), view.noShows.repeatNoShowPatients],
    [L("Active patients", "مرضى نشطون"), view.patients.active],
    [L("New patients", "مرضى جدد"), view.patients.newPatients],
    [L("Returning patients", "مرضى عائدون"), view.patients.returning],
    [L("Offer opt-ins", "مُفعِّلو العروض"), view.patients.optIns],
    [L("Estimated income (EGP)", "الدخل التقديري (ج.م)"), view.income.estimatedEgp],
    [L("Completed visits", "زيارات مكتملة"), view.income.completedVisits],
    [L("Credits used", "رصيد مستهلك"), view.credits.used],
    ...view.credits.byCategory.map(
      (c) => [`${L("Credits", "رصيد")} · ${c.category} (×${c.weight})`, c.credits] as [string, string | number],
    ),
    [L("Reviews", "تقييمات"), view.reviews.count],
    [L("Avg doctor rating", "متوسط تقييم الطبيب"), fmt(view.reviews.avgDoctor)],
    [L("Avg clinic rating", "متوسط تقييم العيادة"), fmt(view.reviews.avgClinic)],
    [L("Avg wait (min)", "متوسط الانتظار (دقيقة)"), fmt(view.operations.avgWaitMinutes)],
    [L("Avg consultation (min)", "متوسط الكشف (دقيقة)"), fmt(view.operations.avgConsultationMinutes)],
    [L("Delay broadcasts", "إشعارات التأخّر"), view.operations.delayBroadcasts],
  ];

  const escape = (cell: string | number) => `"${String(cell).replace(/"/g, '""')}"`;
  const body = rows.map((row) => row.map(escape).join(",")).join("\r\n");
  return "﻿" + body;
}
