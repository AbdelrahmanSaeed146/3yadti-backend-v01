import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import { claimWaitlistOffer, declineWaitlistOffer, getWaitlistOffer } from "../../waitlist/offer.js";

/** Flow 4 waitlist offer/claim — opaque token in the URL is the capability. */

type WaitlistRouteOptions = { db: Db; env: Env };

const TokenParam = z.object({ token: z.string().trim().min(10).max(200) });

const OfferViewSchema = z.object({
  offer_id: z.string().uuid(),
  status: z.string(),
  expires_at: z.string().datetime(),
  seconds_left: z.number(),
  doctor: z.object({ name: z.string() }),
  service: z.object({ name: z.string().nullable() }),
  branch: z.object({ name: z.string().nullable() }),
  starts_at: z.string().datetime().nullable(),
  ends_at: z.string().datetime().nullable(),
});

const ClaimResponse = z.object({
  appointment_id: z.string().uuid(),
  manage_token: z.string(),
  ticket_number: z.number().nullable(),
  starts_at: z.string().datetime(),
  ends_at: z.string().datetime(),
});

function json(content: z.ZodTypeAny, description: string) {
  return { description, content: { "application/json": { schema: content } } };
}

const getOfferRoute = createRoute({
  method: "get",
  path: "/waitlist-offers/{token}",
  operationId: "patientGetWaitlistOffer",
  tags: ["waitlist"],
  request: { params: TokenParam },
  responses: { 200: json(OfferViewSchema, "Waitlist offer detail") },
});

const claimRoute = createRoute({
  method: "post",
  path: "/waitlist-offers/{token}/claim",
  operationId: "patientClaimWaitlistOffer",
  tags: ["waitlist"],
  request: { params: TokenParam },
  responses: { 201: json(ClaimResponse, "Offer claimed — appointment confirmed") },
});

const declineRoute = createRoute({
  method: "post",
  path: "/waitlist-offers/{token}/decline",
  operationId: "patientDeclineWaitlistOffer",
  tags: ["waitlist"],
  request: { params: TokenParam },
  responses: { 200: json(z.object({ status: z.string() }), "Left the waiting list") },
});

export function createWaitlistRoute(options: WaitlistRouteOptions) {
  const route = new OpenAPIHono();
  const { db, env } = options;

  route.openapi(getOfferRoute, async (context) => {
    const { token } = context.req.valid("param");
    return context.json(await getWaitlistOffer(db, env, token));
  });

  route.openapi(claimRoute, async (context) => {
    const { token } = context.req.valid("param");
    return context.json(await claimWaitlistOffer(db, env, token), 201);
  });

  route.openapi(declineRoute, async (context) => {
    const { token } = context.req.valid("param");
    return context.json(await declineWaitlistOffer(db, env, token));
  });

  return route;
}
