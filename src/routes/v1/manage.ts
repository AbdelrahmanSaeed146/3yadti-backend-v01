import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import { cancelAppointment, getManageView, rescheduleAppointment, rescheduleOptions } from "../../manage/service.js";
import { createReview, getReviewByToken, updateReview } from "../../reviews/service.js";

/**
 * Flow 4 manage-link routes — token in the URL is the capability (no login).
 * Action endpoints use `/cancel` and `/reschedule` sub-paths rather than the
 * doc's `:cancel` colon style: Hono can't mix a `{token}` param with a `:action`
 * suffix in one path segment. Behaviour matches the documented contract.
 */

type ManageRouteOptions = { db: Db; env: Env };

const TokenParam = z.object({ token: z.string().trim().min(10).max(200) });
const ReviewParam = z.object({ token: z.string().trim().min(10).max(200), review_id: z.string().uuid() });

const ManageViewSchema = z.object({
  appointment_id: z.string().uuid(),
  state: z.string(),
  clinic: z.object({ slug: z.string(), name: z.string() }),
  doctor: z.object({ name: z.string() }),
  service: z.object({ name: z.string(), duration_minutes: z.number() }),
  branch: z.object({ name: z.string(), city: z.string(), address_line: z.string() }),
  starts_at: z.string().datetime(),
  ends_at: z.string().datetime(),
  ticket_number: z.number().nullable(),
  price_snapshot_egp: z.number().nullable(),
  currency: z.string(),
  can_cancel: z.boolean(),
  can_reschedule: z.boolean(),
  cutoff_minutes: z.number(),
  whatsapp_automation: z.boolean(),
  in_session: z.boolean(),
  now_serving: z.number().nullable(),
  delay_minutes: z.number().nullable(),
  pace_late_minutes: z.number().nullable(),
  with_doctor: z.boolean(),
  manage_token: z.string(),
});

const RescheduleSlotSchema = z.object({
  branch_id: z.string().uuid(),
  starts_at: z.string().datetime(),
  ends_at: z.string().datetime(),
  time_label: z.string(),
  state: z.enum(["free", "taken", "held"]),
});

const RescheduleOptionsSchema = z.object({ day: z.string(), slots: z.array(RescheduleSlotSchema) });
const RescheduleOptionsQuery = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
const RescheduleBody = z.object({ starts_at: z.string().datetime() });
const ReviewBody = z.object({
  doctor_rating: z.number().int().min(1).max(5).optional(),
  clinic_rating: z.number().int().min(1).max(5).optional(),
  doctor_body: z.string().trim().max(2000).optional(),
  clinic_body: z.string().trim().max(2000).optional(),
});

const ReviewDetailSchema = z.object({
  review: z
    .object({
      review_id: z.string().uuid(),
      doctor_rating: z.number().nullable(),
      clinic_rating: z.number().nullable(),
      doctor_body: z.string().nullable(),
      clinic_body: z.string().nullable(),
      edit_until: z.string().datetime().nullable(),
      editable: z.boolean(),
    })
    .nullable(),
});

function json(content: z.ZodTypeAny, description: string) {
  return { description, content: { "application/json": { schema: content } } };
}

const getRoute = createRoute({
  method: "get",
  path: "/manage/{token}",
  operationId: "patientGetManageView",
  tags: ["manage"],
  request: { params: TokenParam },
  responses: { 200: json(ManageViewSchema, "Manage view for a booking") },
});

const cancelRoute = createRoute({
  method: "post",
  path: "/manage/{token}/cancel",
  operationId: "patientCancelAppointment",
  tags: ["manage"],
  request: { params: TokenParam },
  responses: { 200: json(z.object({ appointment_id: z.string().uuid(), state: z.string() }), "Appointment cancelled") },
});

const rescheduleOptionsRoute = createRoute({
  method: "get",
  path: "/manage/{token}/reschedule-options",
  operationId: "patientRescheduleOptions",
  tags: ["manage"],
  request: { params: TokenParam, query: RescheduleOptionsQuery },
  responses: { 200: json(RescheduleOptionsSchema, "Available reschedule slots for a day") },
});

const rescheduleRoute = createRoute({
  method: "post",
  path: "/manage/{token}/reschedule",
  operationId: "patientRescheduleAppointment",
  tags: ["manage"],
  request: { params: TokenParam, body: { content: { "application/json": { schema: RescheduleBody } } } },
  responses: {
    200: json(
      z.object({ appointment_id: z.string().uuid(), starts_at: z.string().datetime(), ends_at: z.string().datetime(), ticket_number: z.number().nullable() }),
      "Appointment rescheduled",
    ),
  },
});

const getReviewRoute = createRoute({
  method: "get",
  path: "/manage/{token}/review",
  operationId: "patientGetReview",
  tags: ["manage"],
  request: { params: TokenParam },
  responses: { 200: json(ReviewDetailSchema, "The review on this booking (null if none)") },
});

const createReviewRoute = createRoute({
  method: "post",
  path: "/manage/{token}/reviews",
  operationId: "patientCreateReview",
  tags: ["manage"],
  request: { params: TokenParam, body: { content: { "application/json": { schema: ReviewBody } } } },
  responses: { 201: json(z.object({ review_id: z.string().uuid(), edit_until: z.string().datetime() }), "Review created") },
});

const updateReviewRoute = createRoute({
  method: "patch",
  path: "/manage/{token}/reviews/{review_id}",
  operationId: "patientUpdateReview",
  tags: ["manage"],
  request: { params: ReviewParam, body: { content: { "application/json": { schema: ReviewBody } } } },
  responses: { 200: json(z.object({ review_id: z.string().uuid() }), "Review updated") },
});

export function createManageRoute(options: ManageRouteOptions) {
  const route = new OpenAPIHono();
  const { db, env } = options;

  route.openapi(getRoute, async (context) => {
    const { token } = context.req.valid("param");
    return context.json(await getManageView(db, env, token));
  });

  route.openapi(cancelRoute, async (context) => {
    const { token } = context.req.valid("param");
    return context.json(await cancelAppointment(db, env, token));
  });

  route.openapi(rescheduleOptionsRoute, async (context) => {
    const { token } = context.req.valid("param");
    const { day } = context.req.valid("query");
    return context.json(await rescheduleOptions(db, env, token, day));
  });

  route.openapi(rescheduleRoute, async (context) => {
    const { token } = context.req.valid("param");
    const body = context.req.valid("json");
    return context.json(await rescheduleAppointment(db, env, token, body.starts_at));
  });

  route.openapi(getReviewRoute, async (context) => {
    const { token } = context.req.valid("param");
    const review = await getReviewByToken(db, env, token);
    return context.json({
      review: review
        ? {
            review_id: review.reviewId,
            doctor_rating: review.doctorRating,
            clinic_rating: review.clinicRating,
            doctor_body: review.doctorBody,
            clinic_body: review.clinicBody,
            edit_until: review.editUntil ? review.editUntil.toISOString() : null,
            editable: review.editable,
          }
        : null,
    });
  });

  route.openapi(createReviewRoute, async (context) => {
    const { token } = context.req.valid("param");
    const body = context.req.valid("json");
    const result = await createReview(db, env, token, {
      ...(body.doctor_rating !== undefined ? { doctorRating: body.doctor_rating } : {}),
      ...(body.clinic_rating !== undefined ? { clinicRating: body.clinic_rating } : {}),
      ...(body.doctor_body !== undefined ? { doctorBody: body.doctor_body } : {}),
      ...(body.clinic_body !== undefined ? { clinicBody: body.clinic_body } : {}),
    });
    return context.json({ review_id: result.reviewId, edit_until: result.editUntil.toISOString() }, 201);
  });

  route.openapi(updateReviewRoute, async (context) => {
    const { token, review_id } = context.req.valid("param");
    const body = context.req.valid("json");
    await updateReview(db, env, token, review_id, {
      ...(body.doctor_rating !== undefined ? { doctorRating: body.doctor_rating } : {}),
      ...(body.clinic_rating !== undefined ? { clinicRating: body.clinic_rating } : {}),
      ...(body.doctor_body !== undefined ? { doctorBody: body.doctor_body } : {}),
      ...(body.clinic_body !== undefined ? { clinicBody: body.clinic_body } : {}),
    });
    return context.json({ review_id });
  });

  return route;
}
