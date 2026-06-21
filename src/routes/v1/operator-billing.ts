import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import { authenticatedAccount } from "../../auth/service.js";
import { EntitlementsSchema, PackageKeySchema } from "../../billing/entitlements.js";
import {
  listOffers,
  offerResponse,
  promoValidationResponse,
  redeemPromoCode,
  validatePromoCode,
} from "../../billing/offers.js";
import {
  cancelSubscription,
  downgradeSubscription,
  getSubscription,
  requestBillingHotAction,
  setAutoPay,
  subscriptionResponse,
  upgradeSubscription,
} from "../../billing/subscription.js";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";

/* ============================================================
   Flow 9 — operator billing routes (the subscription panel, MNY-01).

   S1: GET subscription (billing.view → owner + manager).
   S2: the lifecycle mutations (billing.manage → owner only) —
       upgrade · downgrade · cancel (hot action) · auto-pay (hot action) —
       plus the hot-action OTP challenge endpoint. Reception/doctor 403;
       cross-tenant 404. Real card charging stays simulated.
   ============================================================ */

type OperatorBillingRouteOptions = {
  db: Db;
  env: Env;
};

const ClinicParamsSchema = z.object({ clinic_id: z.string().uuid() });

const CreditsSchema = z.object({
  balance: z.number(),
  monthly_allowance: z.number(),
  floor: z.number(),
  used: z.number(),
});

const OfferSchema = z.object({
  id: z.string(),
  code: z.string(),
  program: z.string(),
  axis: z.string(),
  type: z.string(),
  value: z.number(),
  duration_kind: z.string(),
  status: z.string(),
  redeemed_at: z.string().nullable(),
  starts_at: z.string().nullable(),
  ends_at: z.string().nullable(),
});

const PromoPreviewSchema = z.object({
  code: z.string(),
  program: z.string(),
  axis: z.string(),
  type: z.string(),
  value: z.number(),
  duration_kind: z.string(),
  duration_cycles: z.number().nullable(),
});

const PromoValidationSchema = z.object({
  valid: z.boolean(),
  reason: z.string().nullable(),
  offer: PromoPreviewSchema.nullable(),
  eligible_packages: z.array(z.string()).nullable(),
});

const SubscriptionSchema = z.object({
  package_key: z.string(),
  entitlements: EntitlementsSchema,
  status: z.string(),
  auto_pay: z.boolean(),
  card_on_file: z.boolean(),
  period_start_at: z.string(),
  period_end_at: z.string(),
  renews_on: z.string(),
  grace_expires_at: z.string().nullable(),
  scheduled_downgrade_to: z.string().nullable(),
  canceled_at: z.string().nullable(),
  credits: CreditsSchema,
  available_plans: z.array(EntitlementsSchema),
  active_offer: OfferSchema.nullable(),
});

const SubscriptionBody = z.object({ subscription: SubscriptionSchema });
const MutationBody = z.object({ subscription: SubscriptionSchema, prorated_egp: z.number().optional() });

const PlanChangeSchema = z.object({ package_key: PackageKeySchema });
const HotActionSchema = z.object({ action: z.enum(["cancel", "auto_pay"]) });
const HotConfirmSchema = z.object({ challenge_id: z.string().uuid(), code: z.string().min(1) });
const AutoPaySchema = HotConfirmSchema.extend({ enabled: z.boolean() });

const PromoCodeSchema = z.object({ code: z.string().trim().min(1).max(40) });
const RedeemBody = z.object({ subscription: SubscriptionSchema, offer: OfferSchema });
const OffersBody = z.object({ offers: z.array(OfferSchema) });

const ChallengeSchema = z.object({
  challenge_id: z.string(),
  expires_at: z.string(),
  delivery: z.object({ mode: z.literal("ledger"), dev_code: z.string().optional() }),
});

const getSubscriptionRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/subscription",
  tags: ["operator"],
  request: { params: ClinicParamsSchema },
  responses: {
    200: {
      description: "Subscription panel — tier, entitlements, credit wallet, billing period, plan grid",
      content: { "application/json": { schema: SubscriptionBody } },
    },
  },
});

const upgradeRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/subscription/upgrade",
  tags: ["operator"],
  request: { params: ClinicParamsSchema, body: { content: { "application/json": { schema: PlanChangeSchema } } } },
  responses: {
    200: { description: "Upgraded — instant, prorated (simulated charge)", content: { "application/json": { schema: MutationBody } } },
  },
});

const downgradeRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/subscription/downgrade",
  tags: ["operator"],
  request: { params: ClinicParamsSchema, body: { content: { "application/json": { schema: PlanChangeSchema } } } },
  responses: {
    200: { description: "Downgraded — immediate", content: { "application/json": { schema: SubscriptionBody } } },
  },
});

const hotActionChallengeRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/subscription/hot-action/challenge",
  tags: ["operator"],
  request: { params: ClinicParamsSchema, body: { content: { "application/json": { schema: HotActionSchema } } } },
  responses: {
    200: { description: "Fresh hot-action OTP issued to the owner's phone (simulated delivery)", content: { "application/json": { schema: ChallengeSchema } } },
  },
});

const cancelRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/subscription/cancel",
  tags: ["operator"],
  request: { params: ClinicParamsSchema, body: { content: { "application/json": { schema: HotConfirmSchema } } } },
  responses: {
    200: { description: "Canceled — paid period runs out, then drops to Free", content: { "application/json": { schema: SubscriptionBody } } },
  },
});

const autoPayRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/subscription/auto-pay",
  tags: ["operator"],
  request: { params: ClinicParamsSchema, body: { content: { "application/json": { schema: AutoPaySchema } } } },
  responses: {
    200: { description: "Auto-payment toggled (hot action)", content: { "application/json": { schema: SubscriptionBody } } },
  },
});

const validatePromoRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/promo/validate",
  tags: ["operator"],
  request: { params: ClinicParamsSchema, body: { content: { "application/json": { schema: PromoCodeSchema } } } },
  responses: {
    200: {
      description: "Validate a promo code — shows exactly what it gives before applying (no state change)",
      content: { "application/json": { schema: PromoValidationSchema } },
    },
  },
});

const redeemPromoRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/promo/redeem",
  tags: ["operator"],
  request: { params: ClinicParamsSchema, body: { content: { "application/json": { schema: PromoCodeSchema } } } },
  responses: {
    200: { description: "Redeemed — benefit applied; the refreshed panel + the new wallet entry", content: { "application/json": { schema: RedeemBody } } },
  },
});

const listOffersRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/offers",
  tags: ["operator"],
  request: { params: ClinicParamsSchema },
  responses: {
    200: { description: "The My Offers wallet — every offer the clinic redeemed, with status", content: { "application/json": { schema: OffersBody } } },
  },
});

export function createOperatorBillingRoute(options: OperatorBillingRouteOptions) {
  const route = new OpenAPIHono();

  route.openapi(getSubscriptionRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const view = await getSubscription(options.db, account.user.id, params.clinic_id);
    return context.json({ subscription: subscriptionResponse(view) });
  });

  route.openapi(upgradeRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const result = await upgradeSubscription(options.db, account.user.id, params.clinic_id, body.package_key);
    return context.json({ subscription: subscriptionResponse(result.view), prorated_egp: result.proratedEgp });
  });

  route.openapi(downgradeRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const result = await downgradeSubscription(options.db, account.user.id, params.clinic_id, body.package_key);
    return context.json({ subscription: subscriptionResponse(result.view) });
  });

  route.openapi(hotActionChallengeRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const challenge = await requestBillingHotAction(options.db, options.env, account.user.id, params.clinic_id, account.user.phoneE164, body.action);
    return context.json({
      challenge_id: challenge.challengeId,
      expires_at: challenge.expiresAt.toISOString(),
      delivery: "devCode" in challenge.delivery ? { mode: challenge.delivery.mode, dev_code: challenge.delivery.devCode } : { mode: challenge.delivery.mode },
    });
  });

  route.openapi(cancelRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const view = await cancelSubscription(
      options.db,
      options.env,
      { id: account.user.id, phoneE164: account.user.phoneE164 },
      params.clinic_id,
      { challengeId: body.challenge_id, code: body.code },
    );
    return context.json({ subscription: subscriptionResponse(view) });
  });

  route.openapi(autoPayRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const view = await setAutoPay(
      options.db,
      options.env,
      { id: account.user.id, phoneE164: account.user.phoneE164 },
      params.clinic_id,
      { enabled: body.enabled, challengeId: body.challenge_id, code: body.code },
    );
    return context.json({ subscription: subscriptionResponse(view) });
  });

  route.openapi(validatePromoRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const result = await validatePromoCode(options.db, account.user.id, params.clinic_id, body.code);
    return context.json(promoValidationResponse(result));
  });

  route.openapi(redeemPromoRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const { offer } = await redeemPromoCode(options.db, account.user.id, params.clinic_id, body.code);
    const view = await getSubscription(options.db, account.user.id, params.clinic_id);
    return context.json({ subscription: subscriptionResponse(view), offer: offerResponse(offer) });
  });

  route.openapi(listOffersRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const offers = await listOffers(options.db, account.user.id, params.clinic_id);
    return context.json({ offers: offers.map(offerResponse) });
  });

  async function operator(authorizationHeader: string | undefined) {
    return authenticatedAccount(options.db, options.env, authorizationHeader, "operator");
  }

  return route;
}
