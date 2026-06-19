import { and, eq, sql } from "drizzle-orm";

import { appointments, reviewEdits, reviews } from "../db/schema.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";
import { resolveManageToken } from "../manage/service.js";
import { enqueue } from "../jobs/scheduler.js";
import { queues } from "../jobs/queues.js";
import { recordPatientMessage } from "../notifications/service.js";
import { resolveEntitlements } from "../billing/entitlements.js";
import { tenants } from "../db/schema.js";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";

const REVIEW_EDIT_WINDOW_DAYS = 7; // review_edit_window_days (CONSTANTS_AND_ENUMS §1)

type ReviewInput = { doctorRating?: number; clinicRating?: number; doctorBody?: string; clinicBody?: string };

/** Combined denormalized text the public clinic page (Flow 2) renders. */
function combineBody(doctorBody?: string | null, clinicBody?: string | null): string | null {
  const parts = [doctorBody?.trim() ? `Doctor: ${doctorBody.trim()}` : "", clinicBody?.trim() ? `Clinic: ${clinicBody.trim()}` : ""].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * Reviews (Flow 4, partly Flow-5-coupled).
 *
 * A review may only be left on a SEEN booking. `Seen` is set by the Flow 5
 * operator queue, which does not exist yet — so in real production today no
 * appointment reaches `Seen` and this guard returns 409. This is correct
 * behaviour (not a fake): tests exercise it by forcing an appointment to `Seen`
 * via adminExec, exactly as Flow 5 will. One review per booking (unique on
 * appointment_id); editable for 7 days; the clinic can never delete a review.
 */

export async function createReview(db: Db, env: Env, rawToken: string, input: ReviewInput) {
  if (input.doctorRating === undefined && input.clinicRating === undefined) {
    throw new ApiError(422, "validation_error", "Add at least one rating", [{ field: "rating", reason: "required" }]);
  }
  const { tenantId, appointmentId } = await resolveManageToken(db, env, rawToken);

  return runWithTenant(db, tenantId, async (tx) => {
    const appointment = await loadAppointment(tx, appointmentId);
    if (appointment.state !== "Seen") {
      throw new ApiError(409, "conflict", "You can review a visit after it has been seen.", [{ field: "appointment", reason: "not_seen" }]);
    }

    const editUntil = new Date(Date.now() + REVIEW_EDIT_WINDOW_DAYS * 24 * 60 * 60_000);
    try {
      const inserted = await tx
        .insert(reviews)
        .values({
          tenantId,
          appointmentId,
          doctorId: appointment.doctorId,
          clinicRating: input.clinicRating ?? null,
          doctorRating: input.doctorRating ?? null,
          doctorBody: input.doctorBody?.trim() || null,
          clinicBody: input.clinicBody?.trim() || null,
          body: combineBody(input.doctorBody, input.clinicBody),
          status: "published",
          editUntil,
        })
        .returning({ id: reviews.id });
      const reviewId = inserted[0]!.id;

      const tenant = await tenantRow(tx, tenantId);
      const entitlements = resolveEntitlements(tenant.packageKey);
      const phone = await primaryPhone(tx, appointment.patientId);
      if (phone) {
        const message = await recordPatientMessage(tx, {
          tenantId,
          appointmentId,
          patientId: appointment.patientId,
          recipientPhone: phone,
          templateKey: "review_thanks",
          category: "patient_touch",
          automationEnabled: entitlements.features.whatsappAutomation,
          payload: { reviewId },
        });
        await enqueue(queues.notificationsWhatsapp, { tenantId, messageId: message.id });
      }

      return { reviewId, editUntil };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ApiError(409, "conflict", "You've already reviewed this visit.", [{ field: "review", reason: "already_reviewed" }]);
      }
      throw error;
    }
  });
}

export async function updateReview(db: Db, env: Env, rawToken: string, reviewId: string, input: ReviewInput) {
  const { tenantId, appointmentId } = await resolveManageToken(db, env, rawToken);

  return runWithTenant(db, tenantId, async (tx) => {
    const rows = await tx.select().from(reviews).where(and(eq(reviews.id, reviewId), eq(reviews.appointmentId, appointmentId))).limit(1);
    const review = rows[0];
    if (!review) {
      throw new ApiError(404, "not_found", "Review not found");
    }
    if (!review.editUntil || review.editUntil.getTime() <= Date.now()) {
      throw new ApiError(409, "conflict", "The 7-day window to edit this review has closed.", [{ field: "review", reason: "edit_window_closed" }]);
    }

    await tx.insert(reviewEdits).values({
      tenantId,
      reviewId,
      previous: { doctorRating: review.doctorRating, clinicRating: review.clinicRating, doctorBody: review.doctorBody, clinicBody: review.clinicBody, body: review.body },
    });

    // Merge incoming comment edits with the stored ones, then recompute the
    // combined public `body` so the clinic page stays consistent.
    const nextDoctorBody = input.doctorBody !== undefined ? input.doctorBody.trim() || null : review.doctorBody;
    const nextClinicBody = input.clinicBody !== undefined ? input.clinicBody.trim() || null : review.clinicBody;
    const bodyChanged = input.doctorBody !== undefined || input.clinicBody !== undefined;

    await tx
      .update(reviews)
      .set({
        ...(input.doctorRating !== undefined ? { doctorRating: input.doctorRating } : {}),
        ...(input.clinicRating !== undefined ? { clinicRating: input.clinicRating } : {}),
        ...(input.doctorBody !== undefined ? { doctorBody: nextDoctorBody } : {}),
        ...(input.clinicBody !== undefined ? { clinicBody: nextClinicBody } : {}),
        ...(bodyChanged ? { body: combineBody(nextDoctorBody, nextClinicBody) } : {}),
        updatedAt: new Date(),
      })
      .where(eq(reviews.id, reviewId));

    return { reviewId };
  });
}

/** Load the review tied to a manage token's appointment (for the edit screen).
 *  Returns null when the booking has no review yet. */
export async function getReviewByToken(db: Db, env: Env, rawToken: string) {
  const { tenantId, appointmentId } = await resolveManageToken(db, env, rawToken);

  return runWithTenant(db, tenantId, async (tx) => {
    const rows = await tx.select().from(reviews).where(eq(reviews.appointmentId, appointmentId)).limit(1);
    const review = rows[0];
    if (!review) {
      return null;
    }
    return {
      reviewId: review.id,
      doctorRating: review.doctorRating,
      clinicRating: review.clinicRating,
      doctorBody: review.doctorBody,
      clinicBody: review.clinicBody,
      editUntil: review.editUntil,
      editable: !!review.editUntil && review.editUntil.getTime() > Date.now(),
    };
  });
}

async function loadAppointment(tx: DbTransaction, appointmentId: string) {
  const rows = await tx.select().from(appointments).where(eq(appointments.id, appointmentId)).limit(1);
  const appointment = rows[0];
  if (!appointment) {
    throw new ApiError(404, "not_found", "Appointment not found");
  }
  return appointment;
}

async function tenantRow(tx: DbTransaction, tenantId: string) {
  const rows = await tx.select({ packageKey: tenants.packageKey }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  return rows[0] ?? { packageKey: "free" };
}

async function primaryPhone(tx: DbTransaction, patientId: string): Promise<string | null> {
  const rows = await tx.execute(sql`SELECT phone_e164 FROM patient_phones WHERE patient_id = ${patientId}::uuid ORDER BY is_primary DESC LIMIT 1`);
  return (rows as unknown as { rows: Array<{ phone_e164: string }> }).rows[0]?.phone_e164 ?? null;
}

function isUniqueViolation(error: unknown) {
  return pgErrorCode(error) === "23505";
}

function pgErrorCode(error: unknown, depth = 0): string | undefined {
  if (depth > 4 || typeof error !== "object" || error === null) {
    return undefined;
  }
  const record = error as Record<string, unknown>;
  if (typeof record.code === "string") {
    return record.code;
  }
  return pgErrorCode(record.cause, depth + 1);
}
