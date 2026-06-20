import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import { checkIn, getArrival } from "../../arrival/service.js";

/** Flow 4 arrival — check-in requires the clinic QR/arrival token, not the manage link. */

type ArrivalRouteOptions = { db: Db; env: Env };

const SlugParam = z.object({ clinic_slug: z.string().trim().min(2).max(120) });
const ArrivalQuery = z.object({ phone: z.string().trim().min(6).max(20).optional() });
const CheckInBody = z.object({ arrival_token: z.string().trim().min(6).max(200), phone: z.string().trim().min(6).max(20) });

const ArrivalViewSchema = z.object({
  clinic: z.object({ slug: z.string(), name: z.string() }),
  payment_methods: z.array(z.object({ kind: z.string(), label: z.string() })),
  checked_in: z.boolean(),
  booking: z
    .object({ appointment_id: z.string().uuid(), ticket_number: z.number().nullable(), state: z.string(), starts_at: z.string().datetime() })
    .nullable(),
  now_serving: z.number().nullable(),
  delay_minutes: z.number().nullable(),
  pace_late_minutes: z.number().nullable(),
});

const CheckInResponse = z.object({ appointment_id: z.string().uuid(), state: z.string(), ticket_number: z.number().nullable() });

function json(content: z.ZodTypeAny, description: string) {
  return { description, content: { "application/json": { schema: content } } };
}

const getRoute = createRoute({
  method: "get",
  path: "/arrival/{clinic_slug}",
  operationId: "patientGetArrival",
  tags: ["arrival"],
  request: { params: SlugParam, query: ArrivalQuery },
  responses: { 200: json(ArrivalViewSchema, "Arrival page for a clinic") },
});

const checkInRoute = createRoute({
  method: "post",
  path: "/arrival/{clinic_slug}/check-in",
  operationId: "patientCheckIn",
  tags: ["arrival"],
  request: { params: SlugParam, body: { content: { "application/json": { schema: CheckInBody } } } },
  responses: { 200: json(CheckInResponse, "Checked in (Confirmed → Arrived)") },
});

export function createArrivalRoute(options: ArrivalRouteOptions) {
  const route = new OpenAPIHono();
  const { db, env } = options;

  route.openapi(getRoute, async (context) => {
    const { clinic_slug } = context.req.valid("param");
    const { phone } = context.req.valid("query");
    return context.json(await getArrival(db, env, clinic_slug, phone));
  });

  route.openapi(checkInRoute, async (context) => {
    const { clinic_slug } = context.req.valid("param");
    const body = context.req.valid("json");
    return context.json(await checkIn(db, env, clinic_slug, { arrivalToken: body.arrival_token, phone: body.phone }));
  });

  return route;
}
