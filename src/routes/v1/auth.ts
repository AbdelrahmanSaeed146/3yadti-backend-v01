import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import { authenticatedAccount, requestOtp, verifyOtp } from "../../auth/service.js";
import { normalizeOtpCode, normalizePhoneToE164 } from "../../auth/phone.js";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";

type AuthRouteOptions = {
  db: Db;
  env: Env;
};

const SurfaceSchema = z.enum(["operator", "patient"]);
const PurposeSchema = z.enum(["operator_login", "patient_login"]);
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

const MembershipSchema = z.object({
  membership_id: z.string().uuid(),
  tenant_id: z.string().uuid(),
  slug: z.string(),
  display_name: z.string(),
  role_key: z.string(),
  status: z.string(),
});

const AccountResponseSchema = z.object({
  user: z.object({
    id: z.string().uuid(),
    display_name: z.string(),
    phone_e164: z.string(),
  }),
  memberships: z.array(MembershipSchema),
});

const OtpRequestSchema = z.object({
  phone: PhoneSchema,
  surface: SurfaceSchema,
  purpose: PurposeSchema,
});

const OtpRequestResponseSchema = z.object({
  challenge_id: z.string().uuid(),
  expires_at: z.string().datetime(),
  delivery: z.object({
    mode: z.literal("ledger"),
    dev_code: z.string().optional(),
  }),
});

const OtpVerifySchema = z.object({
  challenge_id: z.string().uuid(),
  code: OtpCodeSchema,
  surface: SurfaceSchema,
});

const OtpVerifyResponseSchema = AccountResponseSchema.extend({
  access_token: z.string(),
  token_type: z.literal("Bearer"),
  expires_at: z.string().datetime(),
});

const requestOtpRoute = createRoute({
  method: "post",
  path: "/auth/otp/request",
  tags: ["auth"],
  request: {
    body: {
      content: {
        "application/json": {
          schema: OtpRequestSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "OTP challenge created",
      content: { "application/json": { schema: OtpRequestResponseSchema } },
    },
  },
});

const verifyOtpRoute = createRoute({
  method: "post",
  path: "/auth/otp/verify",
  tags: ["auth"],
  request: {
    body: {
      content: {
        "application/json": {
          schema: OtpVerifySchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "OTP verified and session issued",
      content: { "application/json": { schema: OtpVerifyResponseSchema } },
    },
  },
});

const meRoute = createRoute({
  method: "get",
  path: "/me",
  tags: ["auth"],
  responses: {
    200: {
      description: "Current authenticated account",
      content: { "application/json": { schema: AccountResponseSchema } },
    },
  },
});

export function createAuthRoute(options: AuthRouteOptions) {
  const route = new OpenAPIHono();

  route.openapi(requestOtpRoute, async (context) => {
    const payload = context.req.valid("json");
    const challenge = await requestOtp(options.db, options.env, {
      phoneE164: payload.phone,
      surface: payload.surface,
      purpose: payload.purpose,
    });

    return context.json(otpChallengeResponse(challenge), 201);
  });

  route.openapi(verifyOtpRoute, async (context) => {
    const payload = context.req.valid("json");
    const session = await verifyOtp(options.db, options.env, {
      challengeId: payload.challenge_id,
      code: payload.code,
      surface: payload.surface,
    });

    return context.json(sessionResponse(session));
  });

  route.openapi(meRoute, async (context) => {
    const account = await authenticatedAccount(options.db, options.env, context.req.header("Authorization"));

    return context.json({
      user: accountUser(account.user),
      memberships: membershipResponse(account.memberships),
    });
  });

  return route;
}

function otpChallengeResponse(challenge: Awaited<ReturnType<typeof requestOtp>>) {
  return {
    challenge_id: challenge.challengeId,
    expires_at: challenge.expiresAt.toISOString(),
    delivery: {
      mode: challenge.delivery.mode,
      ...(challenge.delivery.devCode ? { dev_code: challenge.delivery.devCode } : {}),
    },
  };
}

function sessionResponse(session: Awaited<ReturnType<typeof verifyOtp>>) {
  return {
    access_token: session.accessToken,
    token_type: "Bearer" as const,
    expires_at: session.expiresAt.toISOString(),
    user: accountUser(session.user),
    memberships: membershipResponse(session.memberships),
  };
}

export function accountUser(user: { id: string; displayName: string; phoneE164: string }) {
  return {
    id: user.id,
    display_name: user.displayName,
    phone_e164: user.phoneE164,
  };
}

export function membershipResponse(memberships: Awaited<ReturnType<typeof authenticatedAccount>>["memberships"]) {
  return memberships.map((membership) => ({
    membership_id: membership.membershipId,
    tenant_id: membership.tenantId,
    slug: membership.slug,
    display_name: membership.displayName,
    role_key: membership.roleKey,
    status: membership.status,
  }));
}
