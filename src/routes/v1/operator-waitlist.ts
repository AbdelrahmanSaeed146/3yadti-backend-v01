import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import { authenticatedAccount } from "../../auth/service.js";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import { addToWaitlist, listWaitlist, removeFromWaitlist } from "../../waitlist/operator.js";

type OperatorWaitlistRouteOptions = { db: Db; env: Env };

const ClinicParamsSchema = z.object({ clinic_id: z.string().uuid() });
const EntryParamsSchema = ClinicParamsSchema.extend({ entry_id: z.string().uuid() });

const WaitlistEntrySchema = z.object({
  id: z.string().uuid(),
  position: z.number(),
  patient_id: z.string().uuid(),
  patient_name: z.string(),
  source: z.string(),
  status: z.string(),
  added_at: z.string().datetime(),
  offer_expires_at: z.string().datetime().nullable(),
});

const listRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/waitlist",
  tags: ["operator-waitlist"],
  request: {
    params: ClinicParamsSchema,
    query: z.object({
      doctor_id: z.string().uuid(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    }),
  },
  responses: {
    200: {
      description: "FIFO waiting list for a doctor on a day (Pro+; waitlist.manage)",
      content: {
        "application/json": {
          schema: z.object({ doctor_id: z.string().uuid(), date: z.string(), entries: z.array(WaitlistEntrySchema) }),
        },
      },
    },
  },
});

const AddBodySchema = z.object({
  doctor_id: z.string().uuid(),
  phone: z.string().trim().min(8).max(20),
  name: z.string().trim().min(1).max(120),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  service_id: z.string().uuid().nullable().optional(),
});

const addRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/waitlist",
  tags: ["operator-waitlist"],
  request: { params: ClinicParamsSchema, body: { content: { "application/json": { schema: AddBodySchema } } } },
  responses: {
    201: {
      description: "Added to the END of the FIFO queue (Category A; one-active-per-day → 409; Pro+ → 402)",
      content: { "application/json": { schema: z.object({ id: z.string().uuid(), position: z.number(), preferred_date: z.string() }) } },
    },
  },
});

const removeRoute = createRoute({
  method: "delete",
  path: "/operator/clinics/{clinic_id}/waitlist/{entry_id}",
  tags: ["operator-waitlist"],
  request: { params: EntryParamsSchema },
  responses: {
    200: {
      description: "Removed a waiting entry (a live offer blocks removal → 409; never displaces a booking)",
      content: { "application/json": { schema: z.object({ removed: z.boolean() }) } },
    },
  },
});

export function createOperatorWaitlistRoute(options: OperatorWaitlistRouteOptions) {
  const route = new OpenAPIHono();

  route.openapi(listRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const query = context.req.valid("query");
    return context.json(await listWaitlist(options.db, account.user.id, params.clinic_id, query.doctor_id, query.date));
  });

  route.openapi(addRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const result = await addToWaitlist(options.db, options.env, account.user.id, params.clinic_id, {
      doctorId: body.doctor_id,
      phone: body.phone,
      name: body.name,
      preferredDate: body.date,
      serviceId: body.service_id ?? null,
    });
    return context.json(result, 201);
  });

  route.openapi(removeRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    return context.json(await removeFromWaitlist(options.db, account.user.id, params.clinic_id, params.entry_id));
  });

  return route;

  function operator(authorizationHeader: string | undefined) {
    return authenticatedAccount(options.db, options.env, authorizationHeader, "operator");
  }
}
