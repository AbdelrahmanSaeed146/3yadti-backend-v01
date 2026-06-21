import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import { authenticatedAccount, confirmPhoneChange, createOperatorClinic, listOperatorClinics, requestPhoneChange, requestRecoveryEmail } from "../../auth/service.js";
import { normalizePhoneToE164 } from "../../auth/phone.js";
import { EntitlementsSchema, PackageKeySchema, entitlementsResponse } from "../../billing/entitlements.js";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import {
  acceptInvite,
  changeMemberRole,
  inviteMember,
  leaveClinic,
  listMyPendingInvites,
  listTeam,
  removeMember,
  type RemoveResolution,
  type TeamMember,
} from "../../operator/team.js";
import { declineRequest, executeRequest, listRequests, type OperatorRequestSummary } from "../../operator/requests.js";
import { listReviews, reportReview, type OperatorReview } from "../../operator/reviews.js";
import { getSettings, updateSettings, type ClinicSettings } from "../../operator/settings.js";
import { accountUser, membershipResponse } from "./auth.js";

type OperatorRouteOptions = {
  db: Db;
  env: Env;
};

const SlugSchema = z
  .string()
  .min(2)
  .max(80)
  .transform((rawSlug) => rawSlug.trim().toLowerCase())
  .pipe(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/));
const ClinicSchema = z.object({
  membership_id: z.string().uuid().optional(),
  tenant_id: z.string().uuid(),
  slug: z.string(),
  display_name: z.string(),
  role_key: z.string(),
  status: z.string(),
  package_key: PackageKeySchema,
  entitlements: EntitlementsSchema,
});

const OperatorAccountResponseSchema = z.object({
  user: z.object({
    id: z.string().uuid(),
    display_name: z.string(),
    phone_e164: z.string(),
  }),
  memberships: z.array(ClinicSchema.extend({ membership_id: z.string().uuid() })),
});

const ClinicListResponseSchema = z.object({
  clinics: z.array(ClinicSchema.extend({ membership_id: z.string().uuid() })),
});

const CreateClinicSchema = z.object({
  display_name: z.string().trim().min(2).max(120),
  slug: SlugSchema,
  contact_phone: z
    .string()
    .optional()
    .transform((rawPhone, context) => {
      if (!rawPhone) {
        return undefined;
      }

      const phoneE164 = normalizePhoneToE164(rawPhone);

      if (!phoneE164) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid phone number" });
        return z.NEVER;
      }

      return phoneE164;
    }),
}).strict();

const getAccountRoute = createRoute({
  method: "get",
  path: "/operator/account",
  tags: ["operator"],
  responses: {
    200: {
      description: "Operator account and memberships",
      content: { "application/json": { schema: OperatorAccountResponseSchema } },
    },
  },
});

const listClinicsRoute = createRoute({
  method: "get",
  path: "/operator/clinics",
  tags: ["operator"],
  responses: {
    200: {
      description: "Operator clinic memberships",
      content: { "application/json": { schema: ClinicListResponseSchema } },
    },
  },
});

const createClinicRoute = createRoute({
  method: "post",
  path: "/operator/clinics",
  tags: ["operator"],
  request: {
    body: {
      content: {
        "application/json": {
          schema: CreateClinicSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "Clinic shell created with owner membership",
      content: { "application/json": { schema: z.object({ clinic: ClinicSchema }) } },
    },
  },
});

// ---- Flow 8 S2 · team (TM-01) + invite accept (OPR-02) ---------------------

const ClinicIdParam = z.object({ clinic_id: z.string().uuid() });
const MembershipParam = ClinicIdParam.extend({ membership_id: z.string().uuid() });
const InvitableRoleSchema = z.enum(["manager", "reception", "doctor"]);

const RequiredPhoneSchema = z.string().transform((rawPhone, context) => {
  const phoneE164 = normalizePhoneToE164(rawPhone);
  if (!phoneE164) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid phone number" });
    return z.NEVER;
  }
  return phoneE164;
});

const TeamMemberSchema = z.object({
  membership_id: z.string().uuid(),
  user_id: z.string().uuid(),
  display_name: z.string(),
  phone_e164: z.string().nullable(),
  role_key: z.string(),
  status: z.string(),
  is_self: z.boolean(),
  doctor_id: z.string().uuid().nullable(),
});

const InviteSchema = z.object({
  name: z.string().trim().min(2).max(120),
  phone: RequiredPhoneSchema,
  role_key: InvitableRoleSchema,
});

const ChangeRoleSchema = z.object({ role_key: InvitableRoleSchema });

const RemoveSchema = z
  .object({
    resolution: z
      .union([
        z.object({ mode: z.literal("reassign"), substitute_doctor_id: z.string().uuid() }),
        z.object({ mode: z.literal("cancel") }),
      ])
      .optional(),
  })
  .optional();

const RemoveResultSchema = z.union([
  z.object({ status: z.literal("removed"), membership_id: z.string().uuid(), resolved: z.object({ reassigned: z.number(), cancelled: z.number() }) }),
  z.object({ status: z.literal("needs_resolution"), membership_id: z.string().uuid(), doctor_id: z.string().uuid(), future_bookings: z.number() }),
]);

const listTeamRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/team",
  tags: ["operator"],
  request: { params: ClinicIdParam },
  responses: { 200: { description: "Clinic team roster", content: { "application/json": { schema: z.object({ team: z.array(TeamMemberSchema) }) } } } },
});

const inviteRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/team-invites",
  tags: ["operator"],
  request: { params: ClinicIdParam, body: { content: { "application/json": { schema: InviteSchema } } } },
  responses: { 201: { description: "Member invited (loginable account created)", content: { "application/json": { schema: z.object({ member: TeamMemberSchema }) } } } },
});

const changeRoleRoute = createRoute({
  method: "patch",
  path: "/operator/clinics/{clinic_id}/memberships/{membership_id}",
  tags: ["operator"],
  request: { params: MembershipParam, body: { content: { "application/json": { schema: ChangeRoleSchema } } } },
  responses: { 200: { description: "Member role updated", content: { "application/json": { schema: z.object({ member: TeamMemberSchema }) } } } },
});

const removeRoute = createRoute({
  method: "post",
  // Sub-path (not a `:remove` colon-action): a colon directly after a path
  // param makes Hono capture the suffix into the param, breaking uuid validation.
  path: "/operator/clinics/{clinic_id}/memberships/{membership_id}/remove",
  tags: ["operator"],
  request: { params: MembershipParam, body: { content: { "application/json": { schema: RemoveSchema } }, required: false } },
  responses: { 200: { description: "Member removed, or resolution required (M-LEAVE-DR)", content: { "application/json": { schema: RemoveResultSchema } } } },
});

const listInvitesRoute = createRoute({
  method: "get",
  path: "/operator/invites",
  tags: ["operator"],
  responses: { 200: { description: "The caller's pending invites", content: { "application/json": { schema: z.object({ invites: z.array(z.object({ membership_id: z.string().uuid(), tenant_id: z.string().uuid(), role_key: z.string() })) }) } } } },
});

const acceptInviteRoute = createRoute({
  method: "post",
  path: "/operator/invites/{membership_id}/accept",
  tags: ["operator"],
  request: { params: z.object({ membership_id: z.string().uuid() }) },
  responses: { 200: { description: "Invite accepted", content: { "application/json": { schema: z.object({ clinic_id: z.string().uuid(), role_key: z.string() }) } } } },
});

// ---- Flow 8 S3 · requests inbox (TM-02 · M-DECLINE) ------------------------

const RequestParam = ClinicIdParam.extend({ request_id: z.string().uuid() });

const OperatorRequestSchema = z.object({
  id: z.string().uuid(),
  type: z.string(),
  status: z.string(),
  requested_by_user_id: z.string().uuid().nullable(),
  requested_by_name: z.string().nullable(),
  doctor_id: z.string().uuid().nullable(),
  doctor_name: z.string().nullable(),
  affected_count: z.number(),
  reason: z.string().nullable(),
  payload: z.record(z.unknown()),
  resolution: z.string().nullable(),
  resolved_by_user_id: z.string().uuid().nullable(),
  resolved_by_name: z.string().nullable(),
  resolved_at: z.string().nullable(),
  last_pinged_at: z.string().nullable(),
  created_at: z.string(),
  is_mine: z.boolean(),
});

const ExecuteRequestSchema = z.object({ notify: z.boolean().optional() }).optional();
const DeclineRequestSchema = z.object({ note: z.string().trim().min(1).max(500) });

const ExecuteResultSchema = z.object({
  status: z.literal("executed"),
  request_id: z.string().uuid(),
  affected: z.number(),
  cancelled: z.number(),
  messaged: z.number(),
  manual: z.number(),
});

const listRequestsRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/requests",
  tags: ["operator"],
  request: { params: ClinicIdParam },
  responses: { 200: { description: "Requests inbox (own-scoped for non-executors)", content: { "application/json": { schema: z.object({ requests: z.array(OperatorRequestSchema) }) } } } },
});

const executeRequestRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/requests/{request_id}/execute",
  tags: ["operator"],
  request: { params: RequestParam, body: { content: { "application/json": { schema: ExecuteRequestSchema } }, required: false } },
  responses: { 200: { description: "Request executed through the cost machinery", content: { "application/json": { schema: ExecuteResultSchema } } } },
});

const declineRequestRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/requests/{request_id}/decline",
  tags: ["operator"],
  request: { params: RequestParam, body: { content: { "application/json": { schema: DeclineRequestSchema } } } },
  responses: { 200: { description: "Request declined with a note", content: { "application/json": { schema: z.object({ status: z.literal("declined"), request_id: z.string().uuid() }) } } } },
});

// ---- Flow 8 S4 · reviews (CAT-03) ------------------------------------------

const ReviewParam = ClinicIdParam.extend({ review_id: z.string().uuid() });

const OperatorReviewSchema = z.object({
  id: z.string().uuid(),
  doctor_id: z.string().uuid().nullable(),
  doctor_name: z.string().nullable(),
  clinic_rating: z.number().nullable(),
  doctor_rating: z.number().nullable(),
  body: z.string().nullable(),
  doctor_body: z.string().nullable(),
  clinic_body: z.string().nullable(),
  patient_display_name: z.string(),
  status: z.string(),
  created_at: z.string(),
  reported: z.boolean(),
});

const ReportReviewSchema = z.object({
  reason: z.string().trim().min(1).max(120),
  details: z.string().trim().max(1000).optional(),
});

const listReviewsRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/reviews",
  tags: ["operator"],
  request: { params: ClinicIdParam },
  responses: { 200: { description: "Clinic reviews (own-scoped for doctors)", content: { "application/json": { schema: z.object({ reviews: z.array(OperatorReviewSchema) }) } } } },
});

const reportReviewRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/reviews/{review_id}/report",
  tags: ["operator"],
  request: { params: ReviewParam, body: { content: { "application/json": { schema: ReportReviewSchema } } } },
  responses: { 200: { description: "Review reported to platform moderation", content: { "application/json": { schema: z.object({ status: z.literal("reported"), review_id: z.string().uuid(), report_id: z.string().uuid() }) } } } },
});

// ---- Flow 8 S5 · clinic settings (SET-01) ----------------------------------

const ClinicSettingsSchema = z.object({
  display_name: z.string(),
  contact_phone_e164: z.string().nullable(),
  announcement: z.string().nullable(),
  lead_time_minutes: z.number(),
  cancel_cutoff_minutes: z.number(),
  reschedule_cutoff_minutes: z.number(),
  followup_nudge_enabled: z.boolean(),
  package_key: z.string(),
});

const UpdateSettingsSchema = z
  .object({
    display_name: z.string().trim().min(2).max(120).optional(),
    contact_phone_e164: z.string().trim().max(20).nullable().optional(),
    announcement: z.string().trim().max(280).nullable().optional(),
    lead_time_minutes: z.number().int().min(0).max(720).optional(),
    cancel_cutoff_minutes: z.number().int().min(0).max(1440).optional(),
    reschedule_cutoff_minutes: z.number().int().min(0).max(1440).optional(),
    followup_nudge_enabled: z.boolean().optional(),
  })
  .strict();

const getSettingsRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/settings",
  tags: ["operator"],
  request: { params: ClinicIdParam },
  responses: { 200: { description: "Clinic settings", content: { "application/json": { schema: z.object({ settings: ClinicSettingsSchema }) } } } },
});

const updateSettingsRoute = createRoute({
  method: "patch",
  path: "/operator/clinics/{clinic_id}/settings",
  tags: ["operator"],
  request: { params: ClinicIdParam, body: { content: { "application/json": { schema: UpdateSettingsSchema } } } },
  responses: { 200: { description: "Settings updated", content: { "application/json": { schema: z.object({ settings: ClinicSettingsSchema }) } } } },
});

// ---- Flow 8 S6 · my account (SET-05) ---------------------------------------

const PhoneChangeRequestSchema = z.object({ new_phone: RequiredPhoneSchema });
const PhoneChangeConfirmSchema = z.object({
  old_challenge_id: z.string().uuid(),
  old_code: z.string().min(4).max(8),
  new_challenge_id: z.string().uuid(),
  new_code: z.string().min(4).max(8),
});
const RecoveryEmailSchema = z.object({ email: z.string().email() });

const DeliverySchema = z.object({ mode: z.string(), dev_code: z.string().optional() });

const phoneChangeRequestRoute = createRoute({
  method: "post",
  path: "/operator/account/phone-change/request",
  tags: ["operator"],
  request: { body: { content: { "application/json": { schema: PhoneChangeRequestSchema } } } },
  responses: { 201: { description: "OTPs sent to the old and new numbers", content: { "application/json": { schema: z.object({ old_challenge_id: z.string().uuid(), new_challenge_id: z.string().uuid(), expires_at: z.string(), old_delivery: DeliverySchema, new_delivery: DeliverySchema }) } } } },
});

const phoneChangeConfirmRoute = createRoute({
  method: "post",
  path: "/operator/account/phone-change/confirm",
  tags: ["operator"],
  request: { body: { content: { "application/json": { schema: PhoneChangeConfirmSchema } } } },
  responses: { 200: { description: "Phone number changed", content: { "application/json": { schema: z.object({ ok: z.boolean(), new_phone: z.string() }) } } } },
});

const recoveryEmailRoute = createRoute({
  method: "post",
  path: "/operator/account/recovery-email",
  tags: ["operator"],
  request: { body: { content: { "application/json": { schema: RecoveryEmailSchema } } } },
  responses: { 201: { description: "Verification sent to the recovery email", content: { "application/json": { schema: z.object({ challenge_id: z.string().uuid(), email: z.string(), expires_at: z.string(), delivery: DeliverySchema }) } } } },
});

const leaveClinicRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/leave",
  tags: ["operator"],
  request: { params: ClinicIdParam },
  responses: { 200: { description: "Left the clinic, or owner must resolve a doctor's bookings first", content: { "application/json": { schema: z.union([z.object({ status: z.literal("left") }), z.object({ status: z.literal("needs_owner_resolution"), future_bookings: z.number() })]) } } } },
});

export function createOperatorRoute(options: OperatorRouteOptions) {
  const route = new OpenAPIHono();

  route.openapi(getAccountRoute, async (context) => {
    const account = await authenticatedAccount(options.db, options.env, context.req.header("Authorization"), "operator");

    return context.json({
      user: accountUser(account.user),
      memberships: membershipResponse(account.memberships),
    });
  });

  route.openapi(listClinicsRoute, async (context) => {
    const account = await authenticatedAccount(options.db, options.env, context.req.header("Authorization"), "operator");
    const clinics = await listOperatorClinics(options.db, account.user.id);

    return context.json({ clinics: membershipResponse(clinics) });
  });

  route.openapi(createClinicRoute, async (context) => {
    const account = await authenticatedAccount(options.db, options.env, context.req.header("Authorization"), "operator");
    const payload = context.req.valid("json");
    const clinic = await createOperatorClinic(options.db, withoutUndefined({
      userId: account.user.id,
      displayName: payload.display_name,
      slug: payload.slug,
      contactPhoneE164: payload.contact_phone,
    }));

    return context.json({ clinic: createdClinicResponse(clinic) }, 201);
  });

  const accountOf = (authHeader: string | undefined) => authenticatedAccount(options.db, options.env, authHeader, "operator");

  route.openapi(listTeamRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const team = await listTeam(options.db, account.user.id, params.clinic_id);
    return context.json({ team: team.map(teamMemberResponse) });
  });

  route.openapi(inviteRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const member = await inviteMember(options.db, account.user.id, params.clinic_id, { name: payload.name, phoneE164: payload.phone, roleKey: payload.role_key });
    return context.json({ member: teamMemberResponse(member) }, 201);
  });

  route.openapi(changeRoleRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const member = await changeMemberRole(options.db, account.user.id, params.clinic_id, params.membership_id, payload.role_key);
    return context.json({ member: teamMemberResponse(member) });
  });

  route.openapi(removeRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    let resolution: RemoveResolution;
    if (body?.resolution?.mode === "reassign") {
      resolution = { mode: "reassign", substituteDoctorId: body.resolution.substitute_doctor_id };
    } else if (body?.resolution?.mode === "cancel") {
      resolution = { mode: "cancel" };
    }
    const result = await removeMember(options.db, account.user.id, params.clinic_id, params.membership_id, resolution);
    if (result.status === "needs_resolution") {
      return context.json({ status: "needs_resolution" as const, membership_id: result.membershipId, doctor_id: result.doctorId, future_bookings: result.futureBookings });
    }
    return context.json({ status: "removed" as const, membership_id: result.membershipId, resolved: result.resolved });
  });

  route.openapi(listInvitesRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const invites = await listMyPendingInvites(options.db, account.user.id);
    return context.json({ invites: invites.map((i) => ({ membership_id: i.membershipId, tenant_id: i.tenantId, role_key: i.roleKey })) });
  });

  route.openapi(acceptInviteRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const result = await acceptInvite(options.db, account.user.id, params.membership_id);
    return context.json({ clinic_id: result.clinicId, role_key: result.roleKey });
  });

  route.openapi(listRequestsRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const requests = await listRequests(options.db, account.user.id, params.clinic_id);
    return context.json({ requests: requests.map(requestSummaryResponse) });
  });

  route.openapi(executeRequestRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const result = await executeRequest(options.db, account.user.id, params.clinic_id, params.request_id, { notify: body?.notify });
    return context.json({ status: "executed" as const, request_id: result.requestId, affected: result.affected, cancelled: result.cancelled, messaged: result.messaged, manual: result.manual });
  });

  route.openapi(declineRequestRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const result = await declineRequest(options.db, account.user.id, params.clinic_id, params.request_id, { note: payload.note });
    return context.json({ status: "declined" as const, request_id: result.requestId });
  });

  route.openapi(listReviewsRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const list = await listReviews(options.db, account.user.id, params.clinic_id);
    return context.json({ reviews: list.map(reviewResponse) });
  });

  route.openapi(reportReviewRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const result = await reportReview(options.db, account.user.id, params.clinic_id, params.review_id, { reason: payload.reason, details: payload.details });
    return context.json({ status: "reported" as const, review_id: result.reviewId, report_id: result.reportId });
  });

  route.openapi(getSettingsRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const settings = await getSettings(options.db, account.user.id, params.clinic_id);
    return context.json({ settings: settingsResponse(settings) });
  });

  route.openapi(updateSettingsRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const b = context.req.valid("json");
    // Map only the keys the caller actually sent (snake → camel), so omitted
    // fields are left untouched.
    const patch: Parameters<typeof updateSettings>[3] = {};
    if (b.display_name !== undefined) patch.displayName = b.display_name;
    if (b.contact_phone_e164 !== undefined) patch.contactPhoneE164 = b.contact_phone_e164;
    if (b.announcement !== undefined) patch.announcement = b.announcement;
    if (b.lead_time_minutes !== undefined) patch.leadTimeMinutes = b.lead_time_minutes;
    if (b.cancel_cutoff_minutes !== undefined) patch.cancelCutoffMinutes = b.cancel_cutoff_minutes;
    if (b.reschedule_cutoff_minutes !== undefined) patch.rescheduleCutoffMinutes = b.reschedule_cutoff_minutes;
    if (b.followup_nudge_enabled !== undefined) patch.followupNudgeEnabled = b.followup_nudge_enabled;
    const settings = await updateSettings(options.db, account.user.id, params.clinic_id, patch);
    return context.json({ settings: settingsResponse(settings) });
  });

  route.openapi(phoneChangeRequestRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const { new_phone } = context.req.valid("json");
    const r = await requestPhoneChange(options.db, options.env, account.user.id, new_phone);
    return context.json(
      {
        old_challenge_id: r.oldChallengeId,
        new_challenge_id: r.newChallengeId,
        expires_at: r.expiresAt.toISOString(),
        old_delivery: { mode: r.oldDelivery.mode, ...(r.oldDelivery.devCode ? { dev_code: r.oldDelivery.devCode } : {}) },
        new_delivery: { mode: r.newDelivery.mode, ...(r.newDelivery.devCode ? { dev_code: r.newDelivery.devCode } : {}) },
      },
      201,
    );
  });

  route.openapi(phoneChangeConfirmRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const b = context.req.valid("json");
    const r = await confirmPhoneChange(options.db, options.env, account.user.id, {
      oldChallengeId: b.old_challenge_id,
      oldCode: b.old_code,
      newChallengeId: b.new_challenge_id,
      newCode: b.new_code,
    });
    return context.json({ ok: true, new_phone: r.newPhone });
  });

  route.openapi(recoveryEmailRoute, async (context) => {
    // An operator session is required to reach this route (throws 401 otherwise).
    await accountOf(context.req.header("Authorization"));
    const { email } = context.req.valid("json");
    const r = await requestRecoveryEmail(options.db, options.env, { email, surface: "operator", purpose: "operator_recovery" });
    return context.json(
      { challenge_id: r.challengeId, email: r.email, expires_at: r.expiresAt.toISOString(), delivery: { mode: r.delivery.mode, ...(r.delivery.devCode ? { dev_code: r.delivery.devCode } : {}) } },
      201,
    );
  });

  route.openapi(leaveClinicRoute, async (context) => {
    const account = await accountOf(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const result = await leaveClinic(options.db, account.user.id, params.clinic_id);
    if (result.status === "needs_owner_resolution") {
      return context.json({ status: "needs_owner_resolution" as const, future_bookings: result.futureBookings });
    }
    return context.json({ status: "left" as const });
  });

  return route;
}

function settingsResponse(s: ClinicSettings) {
  return {
    display_name: s.displayName,
    contact_phone_e164: s.contactPhoneE164,
    announcement: s.announcement,
    lead_time_minutes: s.leadTimeMinutes,
    cancel_cutoff_minutes: s.cancelCutoffMinutes,
    reschedule_cutoff_minutes: s.rescheduleCutoffMinutes,
    followup_nudge_enabled: s.followupNudgeEnabled,
    package_key: s.packageKey,
  };
}

function reviewResponse(r: OperatorReview) {
  return {
    id: r.id,
    doctor_id: r.doctorId,
    doctor_name: r.doctorName,
    clinic_rating: r.clinicRating,
    doctor_rating: r.doctorRating,
    body: r.body,
    doctor_body: r.doctorBody,
    clinic_body: r.clinicBody,
    patient_display_name: r.patientDisplayName,
    status: r.status,
    created_at: r.createdAt,
    reported: r.reported,
  };
}

function requestSummaryResponse(r: OperatorRequestSummary) {
  return {
    id: r.id,
    type: r.type,
    status: r.status,
    requested_by_user_id: r.requestedByUserId,
    requested_by_name: r.requestedByName,
    doctor_id: r.doctorId,
    doctor_name: r.doctorName,
    affected_count: r.affectedCount,
    reason: r.reason,
    payload: r.payload,
    resolution: r.resolution,
    resolved_by_user_id: r.resolvedByUserId,
    resolved_by_name: r.resolvedByName,
    resolved_at: r.resolvedAt,
    last_pinged_at: r.lastPingedAt,
    created_at: r.createdAt,
    is_mine: r.isMine,
  };
}

function teamMemberResponse(member: TeamMember) {
  return {
    membership_id: member.membershipId,
    user_id: member.userId,
    display_name: member.displayName,
    phone_e164: member.phoneE164,
    role_key: member.roleKey,
    status: member.status,
    is_self: member.isSelf,
    doctor_id: member.doctorId,
  };
}

function withoutUndefined<T extends Record<string, unknown>>(record: T) {
  return Object.fromEntries(Object.entries(record).filter(([, property]) => property !== undefined)) as {
    [Key in keyof T as undefined extends T[Key] ? Key : Key]: Exclude<T[Key], undefined>;
  };
}

function createdClinicResponse(clinic: Awaited<ReturnType<typeof createOperatorClinic>>) {
  return {
    tenant_id: clinic.id,
    slug: clinic.slug,
    display_name: clinic.displayName,
    role_key: clinic.roleKey,
    status: clinic.status,
    package_key: entitlementsResponse(clinic.packageKey).package_key,
    entitlements: entitlementsResponse(clinic.packageKey),
  };
}
