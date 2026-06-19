import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import { authenticatedAccount, confirmPhoneChange, requestOtp, requestPhoneChange, verifyOtp } from "../../auth/service.js";
import { normalizeOtpCode, normalizePhoneToE164 } from "../../auth/phone.js";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import { accountUser } from "./auth.js";
import {
  eraseFromAllClinics,
  eraseFromClinic,
  getPatientProfile,
  leaveWaitlist,
  mintManageToken,
  updatePatientDetails,
  updatePatientPrivacy,
} from "../../patient/service.js";

/**
 * Flow 4 patient self-service routes.
 *
 * Patient auth reuses the Flow 1 OTP+session machinery (auth/service.ts) with
 * `surface: "patient"` — no new auth logic, just patient-scoped routes the
 * funnel/profile UI can call without sending an operator `surface`/`purpose`.
 * Profile / privacy / erasure are patient-JWT-authed (surface enforced).
 */

type PatientRouteOptions = {
  db: Db;
  env: Env;
};

const PhoneSchema = z.string().transform((rawPhone, context) => {
  const phoneE164 = normalizePhoneToE164(rawPhone);
  if (!phoneE164) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid phone number" });
    return z.NEVER;
  }
  return phoneE164;
});

const OtpCodeSchema = z.string().transform((rawCode, context) => {
  const otpCode = normalizeOtpCode(rawCode);
  if (!otpCode) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "OTP code must be 6 digits" });
    return z.NEVER;
  }
  return otpCode;
});

const PatientUserSchema = z.object({
  id: z.string().uuid(),
  display_name: z.string(),
  phone_e164: z.string(),
});

const OtpRequestSchema = z.object({ phone: PhoneSchema });
const OtpRequestResponseSchema = z.object({
  challenge_id: z.string().uuid(),
  expires_at: z.string().datetime(),
  delivery: z.object({ mode: z.literal("ledger"), dev_code: z.string().optional() }),
});

const OtpVerifySchema = z.object({ challenge_id: z.string().uuid(), code: OtpCodeSchema });
const SessionResponseSchema = z.object({
  access_token: z.string(),
  token_type: z.literal("Bearer"),
  expires_at: z.string().datetime(),
  user: PatientUserSchema,
});

/* ----------------------------- profile schemas ----------------------------- */

const ReviewStatusSchema = z
  .object({
    review_id: z.string().uuid(),
    doctor_rating: z.number().nullable(),
    clinic_rating: z.number().nullable(),
    doctor_body: z.string().nullable(),
    clinic_body: z.string().nullable(),
    editable: z.boolean(),
  })
  .nullable();

const VisitSchema = z.object({
  appointment_id: z.string().uuid(),
  clinic_slug: z.string(),
  clinic_name: z.string(),
  doctor_name: z.string(),
  doctor_slug: z.string().nullable(),
  service_name: z.string().nullable(),
  branch_name: z.string().nullable(),
  starts_at: z.string().datetime(),
  state: z.string(),
  ticket_number: z.number().nullable(),
  price_snapshot_egp: z.number().nullable(),
  // Doctor "instructions for patient" come from the consultation (Flow 5); null today.
  instructions: z.string().nullable(),
  review: ReviewStatusSchema,
});

const WaitlistEntrySchema = z.object({
  waitlist_id: z.string().uuid(),
  clinic_name: z.string(),
  doctor_name: z.string(),
  preferred_date: z.string(),
  position: z.number().nullable(),
  status: z.string(),
});

const ProfileResponseSchema = z.object({
  patient: z.object({ id: z.string().uuid(), display_name: z.string(), dob: z.string().nullable(), gender: z.string().nullable() }),
  upcoming: z.array(VisitSchema),
  past: z.array(VisitSchema),
  dependents: z.array(z.object({ id: z.string().uuid(), name: z.string(), dob: z.string().nullable() })),
  clinics: z.array(
    z.object({
      tenant_id: z.string().uuid(),
      clinic_slug: z.string(),
      clinic_name: z.string(),
      reminders_enabled: z.boolean(),
      marketing_opt_in: z.boolean(),
      erased: z.boolean(),
    }),
  ),
  waitlists: z.array(WaitlistEntrySchema),
});

const ManageLinkResponseSchema = z.object({ token: z.string() });

const DeliverySchema = z.object({ mode: z.literal("ledger"), dev_code: z.string().optional() });
const PhoneChangeRequestSchema = z.object({ new_phone: PhoneSchema });
const PhoneChangeRequestResponseSchema = z.object({
  old_challenge_id: z.string().uuid(),
  new_challenge_id: z.string().uuid(),
  expires_at: z.string().datetime(),
  old_delivery: DeliverySchema,
  new_delivery: DeliverySchema,
});
const PhoneChangeConfirmSchema = z.object({
  old_challenge_id: z.string().uuid(),
  old_code: OtpCodeSchema,
  new_challenge_id: z.string().uuid(),
  new_code: OtpCodeSchema,
});

const DetailsPatchSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  gender: z.string().trim().max(20).optional(),
});

const PrivacyPatchSchema = z.object({
  tenant_id: z.string().uuid(),
  reminders_enabled: z.boolean().optional(),
  marketing_opt_in: z.boolean().optional(),
});

const ErasureSchema = z.object({
  scope: z.enum(["clinic", "all"]),
  tenant_id: z.string().uuid().optional(),
  challenge_id: z.string().uuid(),
  code: OtpCodeSchema,
});

function json(content: z.ZodTypeAny, description: string) {
  return { description, content: { "application/json": { schema: content } } };
}

const requestOtpRoute = createRoute({
  method: "post",
  path: "/patient/auth/otp/request",
  operationId: "patientRequestOtp",
  tags: ["patient"],
  request: { body: { content: { "application/json": { schema: OtpRequestSchema } } } },
  responses: { 201: json(OtpRequestResponseSchema, "Patient OTP challenge created") },
});

const verifyOtpRoute = createRoute({
  method: "post",
  path: "/patient/auth/otp/verify",
  operationId: "patientVerifyOtp",
  tags: ["patient"],
  request: { body: { content: { "application/json": { schema: OtpVerifySchema } } } },
  responses: { 200: json(SessionResponseSchema, "Patient session issued") },
});

const profileRoute = createRoute({
  method: "get",
  path: "/patient/profile",
  operationId: "patientGetProfile",
  tags: ["patient"],
  responses: { 200: json(ProfileResponseSchema, "Cross-clinic patient profile") },
});

const detailsRoute = createRoute({
  method: "patch",
  path: "/patient/profile",
  operationId: "patientUpdateProfile",
  tags: ["patient"],
  request: { body: { content: { "application/json": { schema: DetailsPatchSchema } } } },
  responses: { 200: json(z.object({ ok: z.boolean() }), "Patient details updated") },
});

const privacyRoute = createRoute({
  method: "patch",
  path: "/patient/privacy",
  operationId: "patientUpdatePrivacy",
  tags: ["patient"],
  request: { body: { content: { "application/json": { schema: PrivacyPatchSchema } } } },
  responses: { 200: json(z.object({ ok: z.boolean() }), "Per-clinic privacy updated") },
});

const erasureRoute = createRoute({
  method: "post",
  path: "/patient/erasure-requests",
  operationId: "patientRequestErasure",
  tags: ["patient"],
  request: { body: { content: { "application/json": { schema: ErasureSchema } } } },
  responses: { 200: json(z.object({ scope: z.string(), erased_clinics: z.number() }), "Erasure completed (anonymize-in-place)") },
});

const manageLinkRoute = createRoute({
  method: "post",
  path: "/patient/appointments/{appointment_id}/manage-link",
  operationId: "patientMintManageLink",
  tags: ["patient"],
  request: { params: z.object({ appointment_id: z.string().uuid() }) },
  responses: { 201: json(ManageLinkResponseSchema, "Authenticated manage link minted for an owned appointment") },
});

const leaveWaitlistRoute = createRoute({
  method: "post",
  path: "/patient/waitlists/{waitlist_id}/leave",
  operationId: "patientLeaveWaitlist",
  tags: ["patient"],
  request: { params: z.object({ waitlist_id: z.string().uuid() }) },
  responses: { 200: json(z.object({ ok: z.boolean() }), "Left the waiting list") },
});

const phoneChangeRequestRoute = createRoute({
  method: "post",
  path: "/patient/phone-change/request",
  operationId: "patientRequestPhoneChange",
  tags: ["patient"],
  request: { body: { content: { "application/json": { schema: PhoneChangeRequestSchema } } } },
  responses: { 201: json(PhoneChangeRequestResponseSchema, "OTPs sent to the old and new numbers") },
});

const phoneChangeConfirmRoute = createRoute({
  method: "post",
  path: "/patient/phone-change/confirm",
  operationId: "patientConfirmPhoneChange",
  tags: ["patient"],
  request: { body: { content: { "application/json": { schema: PhoneChangeConfirmSchema } } } },
  responses: { 200: json(z.object({ ok: z.boolean(), new_phone: z.string() }), "Phone number changed") },
});

export function createPatientRoute(options: PatientRouteOptions) {
  const route = new OpenAPIHono();
  const { db, env } = options;

  route.openapi(requestOtpRoute, async (context) => {
    const { phone } = context.req.valid("json");
    const challenge = await requestOtp(db, env, { phoneE164: phone, surface: "patient", purpose: "patient_login" });
    return context.json(
      {
        challenge_id: challenge.challengeId,
        expires_at: challenge.expiresAt.toISOString(),
        delivery: { mode: challenge.delivery.mode, ...(challenge.delivery.devCode ? { dev_code: challenge.delivery.devCode } : {}) },
      },
      201,
    );
  });

  route.openapi(verifyOtpRoute, async (context) => {
    const body = context.req.valid("json");
    const session = await verifyOtp(db, env, { challengeId: body.challenge_id, code: body.code, surface: "patient" });
    return context.json({
      access_token: session.accessToken,
      token_type: "Bearer" as const,
      expires_at: session.expiresAt.toISOString(),
      user: accountUser(session.user),
    });
  });

  route.openapi(profileRoute, async (context) => {
    const account = await authenticatedAccount(db, env, context.req.header("Authorization"), "patient");
    const profile = await getPatientProfile(db, account.user.id);
    return context.json(profile);
  });

  route.openapi(detailsRoute, async (context) => {
    const account = await authenticatedAccount(db, env, context.req.header("Authorization"), "patient");
    const body = context.req.valid("json");
    await updatePatientDetails(db, account.user.id, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.dob !== undefined ? { dob: body.dob } : {}),
      ...(body.gender !== undefined ? { gender: body.gender } : {}),
    });
    return context.json({ ok: true });
  });

  route.openapi(privacyRoute, async (context) => {
    const account = await authenticatedAccount(db, env, context.req.header("Authorization"), "patient");
    const body = context.req.valid("json");
    await updatePatientPrivacy(db, account.user.id, body.tenant_id, {
      ...(body.reminders_enabled !== undefined ? { remindersEnabled: body.reminders_enabled } : {}),
      ...(body.marketing_opt_in !== undefined ? { marketingOptIn: body.marketing_opt_in } : {}),
    });
    return context.json({ ok: true });
  });

  route.openapi(erasureRoute, async (context) => {
    const account = await authenticatedAccount(db, env, context.req.header("Authorization"), "patient");
    const body = context.req.valid("json");
    // Self-erasure requires a fresh patient OTP verified on the patient's own phone.
    await verifyOtp(db, env, { challengeId: body.challenge_id, code: body.code, surface: "patient" });

    if (body.scope === "clinic") {
      if (!body.tenant_id) {
        return context.json({ scope: "clinic", erased_clinics: 0 }, 200);
      }
      const erased = await eraseFromClinic(db, account.user.id, body.tenant_id);
      return context.json({ scope: "clinic", erased_clinics: erased });
    }

    const erased = await eraseFromAllClinics(db, account.user.id);
    return context.json({ scope: "all", erased_clinics: erased });
  });

  route.openapi(manageLinkRoute, async (context) => {
    const account = await authenticatedAccount(db, env, context.req.header("Authorization"), "patient");
    const { appointment_id } = context.req.valid("param");
    const token = await mintManageToken(db, env, account.user.id, appointment_id);
    return context.json({ token }, 201);
  });

  route.openapi(leaveWaitlistRoute, async (context) => {
    const account = await authenticatedAccount(db, env, context.req.header("Authorization"), "patient");
    const { waitlist_id } = context.req.valid("param");
    await leaveWaitlist(db, account.user.id, waitlist_id);
    return context.json({ ok: true });
  });

  route.openapi(phoneChangeRequestRoute, async (context) => {
    const account = await authenticatedAccount(db, env, context.req.header("Authorization"), "patient");
    const { new_phone } = context.req.valid("json");
    const result = await requestPhoneChange(db, env, account.user.id, new_phone);
    return context.json(
      {
        old_challenge_id: result.oldChallengeId,
        new_challenge_id: result.newChallengeId,
        expires_at: result.expiresAt.toISOString(),
        old_delivery: { mode: result.oldDelivery.mode, ...(result.oldDelivery.devCode ? { dev_code: result.oldDelivery.devCode } : {}) },
        new_delivery: { mode: result.newDelivery.mode, ...(result.newDelivery.devCode ? { dev_code: result.newDelivery.devCode } : {}) },
      },
      201,
    );
  });

  route.openapi(phoneChangeConfirmRoute, async (context) => {
    const account = await authenticatedAccount(db, env, context.req.header("Authorization"), "patient");
    const body = context.req.valid("json");
    const result = await confirmPhoneChange(db, env, account.user.id, {
      oldChallengeId: body.old_challenge_id,
      oldCode: body.old_code,
      newChallengeId: body.new_challenge_id,
      newCode: body.new_code,
    });
    return context.json({ ok: true, new_phone: result.newPhone });
  });

  return route;
}
