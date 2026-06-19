import type { Context } from "hono";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import { ApiError } from "../../http/errors.js";
import {
  confirmBooking,
  createBookingSession,
  createHold,
  getBookingSession,
  joinWaitlist,
  listSlots,
  patchPatient,
  releaseHold,
  requestSessionOtp,
  verifySessionOtp,
} from "../../booking/service.js";

type BookingRouteOptions = {
  db: Db;
  env: Env;
};

const SlugSchema = z.string().trim().min(2).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const SessionIdParam = z.object({ session_id: z.string().uuid() });
const HoldParam = z.object({ session_id: z.string().uuid(), hold_id: z.string().uuid() });

const CreateSessionBody = z.object({
  clinic_slug: SlugSchema,
  doctor_id: z.string().uuid(),
  branch_id: z.string().uuid().optional(),
  source: z.string().trim().max(40).optional(),
});

const SlotsQuery = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  // Required: the chosen service's duration drives the slot grid cadence + block
  // length, so the grid cannot be built without it (service is picked at BKG-02,
  // before the time step at BKG-03).
  service_id: z.string().uuid(),
  branch_id: z.string().uuid().optional(),
});

const HoldBody = z.object({
  service_id: z.string().uuid(),
  branch_id: z.string().uuid(),
  starts_at: z.string().datetime(),
});

const PatientBody = z.object({
  phone: z.string().trim().min(6).max(20),
  name: z.string().trim().min(1).max(120),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  gender: z.string().trim().max(20).optional(),
  who_for: z.enum(["me", "dependent"]),
  dependent: z
    .object({
      name: z.string().trim().min(1).max(120),
      dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      gender: z.string().trim().max(20).optional(),
    })
    .optional(),
  note: z.string().trim().max(500).optional(),
  consent: z.boolean(),
  marketing_opt_in: z.boolean().default(false),
});

const OtpVerifyBody = z.object({ code: z.string().trim().min(4).max(12) });
const WaitlistBody = z.object({ preferred_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

const SlotSchema = z.object({
  branch_id: z.string().uuid(),
  starts_at: z.string().datetime(),
  ends_at: z.string().datetime(),
  time_label: z.string(),
  state: z.enum(["free", "taken", "held"]),
});

const SessionResponse = z.object({
  session_id: z.string().uuid(),
  session_token: z.string(),
  expires_at: z.string().datetime(),
  next_step: z.enum(["branch", "service"]),
  package_key: z.string(),
  doctor: z.object({ id: z.string().uuid(), slug: z.string(), display_name: z.string() }),
});

const SessionViewResponse = z.object({
  session_id: z.string().uuid(),
  status: z.string(),
  doctor_id: z.string().uuid(),
  branch_id: z.string().uuid().nullable(),
  service_id: z.string().uuid().nullable(),
  phone_e164: z.string().nullable(),
  package_key: z.string(),
  expires_at: z.string().datetime(),
  hold: z.object({ hold_id: z.string().uuid(), starts_at: z.string().datetime(), expires_at: z.string().datetime() }).nullable(),
});

const SlotsResponse = z.object({
  day: z.string(),
  waitlist_eligible: z.boolean(),
  slots: z.array(SlotSchema),
});

const HoldResponse = z.object({
  hold_id: z.string().uuid(),
  expires_at: z.string().datetime(),
  starts_at: z.string().datetime(),
  ends_at: z.string().datetime(),
});

const OtpChallengeResponse = z.object({
  challenge_id: z.string().uuid(),
  expires_at: z.string().datetime(),
  delivery: z.object({ mode: z.literal("ledger"), dev_code: z.string().optional() }),
});

const ConfirmResponse = z.object({
  appointment_id: z.string().uuid(),
  manage_token: z.string(),
  ticket_number: z.number(),
  starts_at: z.string().datetime(),
  ends_at: z.string().datetime(),
  price_snapshot_egp: z.number().nullable(),
  currency: z.string(),
  package_key: z.string(),
  whatsapp_automation: z.boolean(),
  clinic: z.object({ slug: z.string(), display_name: z.string() }),
  doctor: z.object({ slug: z.string(), display_name: z.string() }),
  service: z.object({ name: z.string(), duration_minutes: z.number() }),
  branch: z.object({ name: z.string(), city: z.string(), address_line: z.string() }),
});

const WaitlistResponse = z.object({
  waitlist_entry_id: z.string().uuid(),
  position: z.number(),
  preferred_date: z.string(),
});

function json(content: z.ZodTypeAny, description: string) {
  return { description, content: { "application/json": { schema: content } } };
}

function bearerToken(context: Context): string {
  const header = context.req.header("Authorization");
  const token = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;

  if (!token) {
    throw new ApiError(401, "unauthenticated", "Missing booking session token");
  }

  return token;
}

function deliveryResponse(delivery: { mode: "ledger"; devCode?: string }) {
  return { mode: delivery.mode, ...(delivery.devCode ? { dev_code: delivery.devCode } : {}) };
}

const createSessionRoute = createRoute({
  method: "post",
  path: "/public/booking-sessions",
  operationId: "publicCreateBookingSession",
  tags: ["booking"],
  request: { body: { content: { "application/json": { schema: CreateSessionBody } } } },
  responses: { 201: json(SessionResponse, "Booking session created") },
});

const getSessionRoute = createRoute({
  method: "get",
  path: "/public/booking-sessions/{session_id}",
  operationId: "publicGetBookingSession",
  tags: ["booking"],
  request: { params: SessionIdParam },
  responses: { 200: json(SessionViewResponse, "Booking session state") },
});

const getSlotsRoute = createRoute({
  method: "get",
  path: "/public/booking-sessions/{session_id}/slots",
  operationId: "publicListBookingSlots",
  tags: ["booking"],
  request: { params: SessionIdParam, query: SlotsQuery },
  responses: { 200: json(SlotsResponse, "Slot grid for a day") },
});

const createHoldRoute = createRoute({
  method: "post",
  path: "/public/booking-sessions/{session_id}/holds",
  operationId: "publicCreateBookingHold",
  tags: ["booking"],
  request: { params: SessionIdParam, body: { content: { "application/json": { schema: HoldBody } } } },
  responses: { 201: json(HoldResponse, "Pencil hold created") },
});

const releaseHoldRoute = createRoute({
  method: "delete",
  path: "/public/booking-sessions/{session_id}/holds/{hold_id}",
  operationId: "publicReleaseBookingHold",
  tags: ["booking"],
  request: { params: HoldParam },
  responses: { 204: { description: "Hold released" } },
});

const patchPatientRoute = createRoute({
  method: "patch",
  path: "/public/booking-sessions/{session_id}/patient",
  operationId: "publicUpdateBookingPatient",
  tags: ["booking"],
  request: { params: SessionIdParam, body: { content: { "application/json": { schema: PatientBody } } } },
  responses: { 200: json(z.object({ otp_required: z.boolean() }), "Patient draft saved") },
});

const requestOtpRoute = createRoute({
  method: "post",
  path: "/public/booking-sessions/{session_id}/otp/request",
  operationId: "publicRequestBookingOtp",
  tags: ["booking"],
  request: { params: SessionIdParam },
  responses: { 200: json(OtpChallengeResponse, "Booking OTP requested") },
});

const verifyOtpRoute = createRoute({
  method: "post",
  path: "/public/booking-sessions/{session_id}/otp/verify",
  operationId: "publicVerifyBookingOtp",
  tags: ["booking"],
  request: { params: SessionIdParam, body: { content: { "application/json": { schema: OtpVerifyBody } } } },
  responses: { 200: json(z.object({ status: z.string() }), "Booking OTP verified") },
});

const confirmRoute = createRoute({
  method: "post",
  path: "/public/booking-sessions/{session_id}/confirm",
  operationId: "publicConfirmBookingSession",
  tags: ["booking"],
  request: { params: SessionIdParam },
  responses: { 201: json(ConfirmResponse, "Appointment confirmed") },
});

const waitlistRoute = createRoute({
  method: "post",
  path: "/public/waitlist",
  operationId: "publicJoinWaitlist",
  tags: ["booking"],
  request: { body: { content: { "application/json": { schema: WaitlistBody.extend({ session_id: z.string().uuid() }) } } } },
  responses: { 201: json(WaitlistResponse, "Joined the waiting list") },
});

export function createBookingRoute(options: BookingRouteOptions) {
  const route = new OpenAPIHono();
  const { db, env } = options;

  route.openapi(createSessionRoute, async (context) => {
    const body = context.req.valid("json");
    const session = await createBookingSession(db, env, {
      clinicSlug: body.clinic_slug,
      doctorId: body.doctor_id,
      branchId: body.branch_id ?? null,
      ...(body.source ? { source: body.source } : {}),
    });

    return context.json(
      {
        session_id: session.sessionId,
        session_token: session.sessionToken,
        expires_at: session.expiresAt.toISOString(),
        next_step: session.nextStep,
        package_key: session.packageKey,
        doctor: { id: session.doctor.id, slug: session.doctor.slug, display_name: session.doctor.displayName },
      },
      201,
    );
  });

  route.openapi(getSessionRoute, async (context) => {
    const { session_id } = context.req.valid("param");
    const session = await getBookingSession(db, env, session_id, bearerToken(context));

    return context.json({
      session_id: session.sessionId,
      status: session.status,
      doctor_id: session.doctorId,
      branch_id: session.branchId,
      service_id: session.serviceId,
      phone_e164: session.phoneE164,
      package_key: session.packageKey,
      expires_at: session.expiresAt.toISOString(),
      hold: session.hold
        ? { hold_id: session.hold.holdId, starts_at: session.hold.startsAt.toISOString(), expires_at: session.hold.expiresAt.toISOString() }
        : null,
    });
  });

  route.openapi(getSlotsRoute, async (context) => {
    const { session_id } = context.req.valid("param");
    const query = context.req.valid("query");
    const result = await listSlots(db, env, session_id, bearerToken(context), {
      day: query.day,
      serviceId: query.service_id,
      branchId: query.branch_id ?? null,
    });

    return context.json({
      day: result.day,
      waitlist_eligible: result.waitlistEligible,
      slots: result.slots.map((slot) => ({
        branch_id: slot.branchId,
        starts_at: slot.startsAt.toISOString(),
        ends_at: slot.endsAt.toISOString(),
        time_label: slot.timeLabel,
        state: slot.state,
      })),
    });
  });

  route.openapi(createHoldRoute, async (context) => {
    const { session_id } = context.req.valid("param");
    const body = context.req.valid("json");
    const hold = await createHold(db, env, session_id, bearerToken(context), {
      serviceId: body.service_id,
      branchId: body.branch_id,
      startsAt: body.starts_at,
    });

    return context.json(
      {
        hold_id: hold.holdId,
        expires_at: hold.expiresAt.toISOString(),
        starts_at: hold.startsAt.toISOString(),
        ends_at: hold.endsAt.toISOString(),
      },
      201,
    );
  });

  route.openapi(releaseHoldRoute, async (context) => {
    const { session_id, hold_id } = context.req.valid("param");
    await releaseHold(db, env, session_id, bearerToken(context), hold_id);
    return context.body(null, 204);
  });

  route.openapi(patchPatientRoute, async (context) => {
    const { session_id } = context.req.valid("param");
    const body = context.req.valid("json");
    const result = await patchPatient(db, env, session_id, bearerToken(context), {
      phoneE164: body.phone,
      accountHolderName: body.name,
      accountHolderDob: body.dob ?? null,
      accountHolderGender: body.gender ?? null,
      whoFor: body.who_for,
      dependent: body.dependent
        ? { name: body.dependent.name, dob: body.dependent.dob ?? null, gender: body.dependent.gender ?? null }
        : null,
      marketingOptIn: body.marketing_opt_in,
      consent: body.consent,
    });

    return context.json({ otp_required: result.otpRequired });
  });

  route.openapi(requestOtpRoute, async (context) => {
    const { session_id } = context.req.valid("param");
    const challenge = await requestSessionOtp(db, env, session_id, bearerToken(context));

    return context.json({
      challenge_id: challenge.challengeId,
      expires_at: challenge.expiresAt.toISOString(),
      delivery: deliveryResponse(challenge.delivery),
    });
  });

  route.openapi(verifyOtpRoute, async (context) => {
    const { session_id } = context.req.valid("param");
    const body = context.req.valid("json");
    const result = await verifySessionOtp(db, env, session_id, bearerToken(context), body.code);
    return context.json({ status: result.status });
  });

  route.openapi(confirmRoute, async (context) => {
    const { session_id } = context.req.valid("param");
    const idempotencyKey = context.req.header("Idempotency-Key");

    if (!idempotencyKey) {
      throw new ApiError(428, "precondition_required", "Idempotency-Key header is required to confirm a booking");
    }

    const result = await confirmBooking(db, env, session_id, bearerToken(context), idempotencyKey);

    return context.json(
      {
        appointment_id: result.appointmentId,
        manage_token: result.manageToken,
        ticket_number: result.ticketNumber,
        starts_at: result.startsAt.toISOString(),
        ends_at: result.endsAt.toISOString(),
        price_snapshot_egp: result.priceSnapshotEgp,
        currency: result.currency,
        package_key: result.packageKey,
        whatsapp_automation: result.whatsappAutomation,
        clinic: { slug: result.clinic.slug, display_name: result.clinic.displayName },
        doctor: { slug: result.doctor.slug, display_name: result.doctor.displayName },
        service: { name: result.service.name, duration_minutes: result.service.durationMinutes },
        branch: { name: result.branch.name, city: result.branch.city, address_line: result.branch.addressLine },
      },
      201,
    );
  });

  route.openapi(waitlistRoute, async (context) => {
    const body = context.req.valid("json");
    const result = await joinWaitlist(db, env, body.session_id, bearerToken(context), { preferredDate: body.preferred_date });

    return context.json(
      {
        waitlist_entry_id: result.waitlistEntryId,
        position: result.position,
        preferred_date: result.preferredDate,
      },
      201,
    );
  });

  return route;
}
