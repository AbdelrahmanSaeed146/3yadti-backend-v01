import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import { authenticatedAccount } from "../../auth/service.js";
import { EntitlementsSchema } from "../../billing/entitlements.js";
import { getSubscription, subscriptionResponse } from "../../billing/subscription.js";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";

/* ============================================================
   Flow 9 — operator billing routes.

   S1: GET /operator/clinics/{clinic_id}/subscription — the subscription panel
   read model (billing.view → owner + manager). Lifecycle mutations and the
   hot-action OTP endpoints land in S2 on this same router.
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
  active_offer: z.null(),
});

const getSubscriptionRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/subscription",
  tags: ["operator"],
  request: { params: ClinicParamsSchema },
  responses: {
    200: {
      description: "Subscription panel — tier, entitlements, credit wallet, billing period",
      content: { "application/json": { schema: z.object({ subscription: SubscriptionSchema }) } },
    },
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

  async function operator(authorizationHeader: string | undefined) {
    return authenticatedAccount(options.db, options.env, authorizationHeader, "operator");
  }

  return route;
}
