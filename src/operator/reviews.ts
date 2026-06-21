import { and, desc, eq, inArray, ne } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { doctors, reviewReports, reviews, tenants } from "../db/schema.js";
import { runWithTenant } from "../db/tenant.js";
import { requirePermission, withPermission } from "../auth/permissions.js";
import { writeAuditLog } from "../audit/service.js";
import { ownDoctorId } from "../bookings/service.js";
import { getRequestContext } from "../http/middleware/request-context.js";
import { ApiError } from "../http/errors.js";

/* ============================================================
   Operator Reviews (CAT-03). Clinic-wide list — owner/manager see
   ALL; a doctor sees HER OWN (own-scope). There is NO delete for
   anyone: the answer to a bad review is the operation, not
   censorship. The only action is REPORT abuse → it logs a
   review_reports row for platform moderation and does NOT change
   the review's public visibility.

   Gates: review.view + review.report → owner + manager + doctor
   (doctor own-scope layered in). Reception holds neither → no tab.
   ============================================================ */

const PERM_VIEW = "review.view";
const PERM_REPORT = "review.report";

function currentRequestId(): string {
  return getRequestContext()?.requestId ?? "system";
}

export interface OperatorReview {
  id: string;
  doctorId: string | null;
  doctorName: string | null;
  clinicRating: number | null;
  doctorRating: number | null;
  body: string | null;
  doctorBody: string | null;
  clinicBody: string | null;
  patientDisplayName: string;
  status: string;
  createdAt: string;
  reported: boolean;
}

/** CAT-03 list — owner/manager see all; a doctor sees only her own reviews. */
export async function listReviews(db: Db, userId: string, clinicId: string): Promise<OperatorReview[]> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_VIEW);

  return runWithTenant(db, clinicId, async (tx) => {
    const ownDoctor = roleKey === "doctor" ? await ownDoctorId(tx, clinicId, userId) : null;
    // A doctor not linked to a doctor row has no reviews to see.
    if (roleKey === "doctor" && !ownDoctor) {
      return [];
    }

    const rows = await tx
      .select({
        id: reviews.id,
        doctorId: reviews.doctorId,
        doctorName: doctors.displayName,
        clinicRating: reviews.clinicRating,
        doctorRating: reviews.doctorRating,
        body: reviews.body,
        doctorBody: reviews.doctorBody,
        clinicBody: reviews.clinicBody,
        patientDisplayName: reviews.patientDisplayName,
        status: reviews.status,
        createdAt: reviews.createdAt,
      })
      .from(reviews)
      .leftJoin(doctors, eq(doctors.id, reviews.doctorId))
      // platform-hidden reviews drop out of the operator list; reported ones stay
      // visible (reporting is not censorship).
      .where(and(ne(reviews.status, "hidden"), roleKey === "doctor" ? eq(reviews.doctorId, ownDoctor as string) : undefined))
      .orderBy(desc(reviews.createdAt))
      .limit(200);

    const reviewIds = rows.map((r) => r.id);
    const reportedSet = new Set<string>();
    if (reviewIds.length > 0) {
      const reps = await tx
        .select({ reviewId: reviewReports.reviewId })
        .from(reviewReports)
        .where(and(inArray(reviewReports.reviewId, reviewIds), eq(reviewReports.status, "open")));
      for (const rep of reps) {
        if (rep.reviewId) reportedSet.add(rep.reviewId);
      }
    }

    return rows.map((r) => ({
      id: r.id,
      doctorId: r.doctorId,
      doctorName: r.doctorName ?? null,
      clinicRating: r.clinicRating,
      doctorRating: r.doctorRating,
      body: r.body,
      doctorBody: r.doctorBody,
      clinicBody: r.clinicBody,
      patientDisplayName: r.patientDisplayName,
      status: r.status,
      createdAt: r.createdAt.toISOString(),
      reported: reportedSet.has(r.id),
    }));
  });
}

/** CAT-03 report — owner/manager/doctor. Logs a moderation report for a
 *  specific review WITHOUT changing its public visibility (no censorship). */
export async function reportReview(
  db: Db,
  userId: string,
  clinicId: string,
  reviewId: string,
  input: { reason: string; details?: string | null | undefined },
): Promise<{ status: "reported"; reviewId: string; reportId: string }> {
  const reason = (input.reason ?? "").trim();
  if (!reason) {
    throw new ApiError(422, "validation_error", "A reason is required to report a review.", [{ field: "reason", reason: "required" }]);
  }

  return withPermission(db, userId, clinicId, PERM_REPORT, async (tx, ctx) => {
    const row = await tx
      .select({ id: reviews.id })
      .from(reviews)
      .where(and(eq(reviews.id, reviewId), eq(reviews.tenantId, clinicId)))
      .limit(1);
    if (!row[0]) {
      throw new ApiError(404, "not_found", "Review not found");
    }

    const slugRow = await tx.select({ slug: tenants.slug }).from(tenants).where(eq(tenants.id, clinicId)).limit(1);
    const clinicSlug = slugRow[0]?.slug ?? clinicId;

    const inserted = await tx
      .insert(reviewReports)
      .values({ tenantId: clinicId, clinicSlug, reviewId, reportedByUserId: ctx.userId, reason, details: input.details ?? null })
      .returning({ id: reviewReports.id });
    const reportId = inserted[0]!.id;

    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: ctx.userId,
      action: "review.report",
      targetType: "review",
      targetId: reviewId,
      requestId: currentRequestId(),
      metadata: { reason, reportId },
    });

    return { status: "reported", reviewId, reportId };
  });
}
