import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import { authenticatedAccount } from "../../auth/service.js";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import {
  createAvailabilityException,
  createClosure,
  deleteAvailabilityException,
  deleteClosure,
  getSchedule,
  updateAvailabilityRule,
} from "../../schedule/service.js";

type OperatorScheduleRouteOptions = {
  db: Db;
  env: Env;
};

const ClinicParamsSchema = z.object({ clinic_id: z.string().uuid() });
const DoctorParamsSchema = ClinicParamsSchema.extend({ doctor_id: z.string().uuid() });
const RuleParamsSchema = ClinicParamsSchema.extend({ rule_id: z.string().uuid() });
const ExceptionParamsSchema = ClinicParamsSchema.extend({ exception_id: z.string().uuid() });
const ClosureParamsSchema = ClinicParamsSchema.extend({ closure_id: z.string().uuid() });

const TimeSchema = z.string().regex(/^\d{2}:\d{2}$/);
const DateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const WeeklyRuleSchema = z.object({
  id: z.string().uuid(),
  branch_id: z.string().uuid(),
  branch_name: z.string(),
  day_of_week: z.number(),
  start_time: z.string(),
  end_time: z.string(),
  slot_duration_minutes: z.number(),
  status: z.string(),
});

const ExceptionSchema = z.object({
  id: z.string().uuid(),
  doctor_id: z.string().uuid(),
  branch_id: z.string().uuid(),
  branch_name: z.string(),
  exception_date: z.string(),
  kind: z.enum(["day_off", "custom_hours"]),
  start_time: z.string().nullable(),
  end_time: z.string().nullable(),
  reason: z.string().nullable(),
});

const ClosureSchema = z.object({
  id: z.string().uuid(),
  branch_id: z.string().uuid().nullable(),
  branch_name: z.string().nullable(),
  starts_on: z.string(),
  ends_on: z.string(),
  reason: z.string().nullable(),
});

const ScheduleSchema = z.object({
  doctor_id: z.string().uuid().nullable(),
  weekly: z.array(WeeklyRuleSchema),
  exceptions: z.array(ExceptionSchema),
  closures: z.array(ClosureSchema),
  booking_rules: z.object({ lead_time_minutes: z.number(), cancel_cutoff_minutes: z.number() }),
});

const ChangeResultSchema = z.object({
  mode: z.enum(["applied", "requested", "executed"]),
  affected: z.number(),
  cancelled: z.number(),
  messaged: z.number(),
  manual: z.number(),
  request_id: z.string().uuid().optional(),
  exception_ids: z.array(z.string().uuid()).optional(),
  closure_id: z.string().uuid().optional(),
});

const UpdateRuleBodySchema = z.object({
  start_time: TimeSchema.optional(),
  end_time: TimeSchema.optional(),
  slot_duration_minutes: z.number().int().positive().optional(),
  status: z.enum(["active", "inactive"]).optional(),
});

const ExceptionBodySchema = z.object({
  branch_id: z.string().uuid().optional(),
  exception_date: DateSchema,
  end_date: DateSchema.optional(),
  kind: z.enum(["day_off", "custom_hours"]),
  start_time: TimeSchema.optional(),
  end_time: TimeSchema.optional(),
  slot_duration_minutes: z.number().int().positive().optional(),
  reason: z.string().optional(),
  notify: z.boolean().optional(),
});

const ClosureBodySchema = z.object({
  branch_id: z.string().uuid().optional(),
  starts_on: DateSchema,
  ends_on: DateSchema,
  reason: z.string().optional(),
  notify: z.boolean().optional(),
});

const getScheduleRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/schedule",
  tags: ["operator-schedule"],
  request: { params: ClinicParamsSchema, query: z.object({ doctor_id: z.string().uuid().optional() }) },
  responses: { 200: { description: "A doctor's weekly hours + exceptions, clinic closures, and booking rules (CAT-02)", content: { "application/json": { schema: ScheduleSchema } } } },
});

const updateRuleRoute = createRoute({
  method: "patch",
  path: "/operator/clinics/{clinic_id}/availability-rules/{rule_id}",
  tags: ["operator-schedule"],
  request: { params: RuleParamsSchema, body: { content: { "application/json": { schema: UpdateRuleBodySchema } } } },
  responses: { 200: { description: "Weekly rule updated (Category A — instant, silent)", content: { "application/json": { schema: z.object({ rule: WeeklyRuleSchema }) } } } },
});

const createExceptionRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/doctors/{doctor_id}/availability-exceptions",
  tags: ["operator-schedule"],
  request: { params: DoctorParamsSchema, body: { content: { "application/json": { schema: ExceptionBodySchema } } } },
  responses: { 200: { description: "Day-off / custom-hours exception — the two-case rule (instant / request / execute)", content: { "application/json": { schema: ChangeResultSchema } } } },
});

const deleteExceptionRoute = createRoute({
  method: "delete",
  path: "/operator/clinics/{clinic_id}/availability-exceptions/{exception_id}",
  tags: ["operator-schedule"],
  request: { params: ExceptionParamsSchema },
  responses: { 200: { description: "Exception removed (re-opens the date — no patient message)", content: { "application/json": { schema: z.object({ deleted: z.boolean() }) } } } },
});

const createClosureRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/closures",
  tags: ["operator-schedule"],
  request: { params: ClinicParamsSchema, body: { content: { "application/json": { schema: ClosureBodySchema } } } },
  responses: { 200: { description: "Clinic closure declared (owner/manager; bulk-cancels affected bookings)", content: { "application/json": { schema: ChangeResultSchema } } } },
});

const deleteClosureRoute = createRoute({
  method: "delete",
  path: "/operator/clinics/{clinic_id}/closures/{closure_id}",
  tags: ["operator-schedule"],
  request: { params: ClosureParamsSchema },
  responses: { 200: { description: "Closure removed (re-opens the dates — no patient message)", content: { "application/json": { schema: z.object({ deleted: z.boolean() }) } } } },
});

export function createOperatorScheduleRoute(options: OperatorScheduleRouteOptions) {
  const route = new OpenAPIHono();

  route.openapi(getScheduleRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const query = context.req.valid("query");
    const schedule = await getSchedule(options.db, account.user.id, params.clinic_id, query.doctor_id);
    return context.json(schedule);
  });

  route.openapi(updateRuleRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const result = await updateAvailabilityRule(options.db, account.user.id, params.clinic_id, params.rule_id, {
      startTime: body.start_time,
      endTime: body.end_time,
      slotDurationMinutes: body.slot_duration_minutes,
      status: body.status,
    });
    return context.json(result);
  });

  route.openapi(createExceptionRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const result = await createAvailabilityException(options.db, account.user.id, params.clinic_id, params.doctor_id, {
      branchId: body.branch_id ?? null,
      exceptionDate: body.exception_date,
      endDate: body.end_date ?? null,
      kind: body.kind,
      startTime: body.start_time ?? null,
      endTime: body.end_time ?? null,
      slotDurationMinutes: body.slot_duration_minutes ?? null,
      reason: body.reason ?? null,
      notify: body.notify,
    });
    return context.json(result);
  });

  route.openapi(deleteExceptionRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const result = await deleteAvailabilityException(options.db, account.user.id, params.clinic_id, params.exception_id);
    return context.json(result);
  });

  route.openapi(createClosureRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const result = await createClosure(options.db, account.user.id, params.clinic_id, {
      branchId: body.branch_id ?? null,
      startsOn: body.starts_on,
      endsOn: body.ends_on,
      reason: body.reason ?? null,
      notify: body.notify,
    });
    return context.json(result);
  });

  route.openapi(deleteClosureRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const result = await deleteClosure(options.db, account.user.id, params.clinic_id, params.closure_id);
    return context.json(result);
  });

  return route;

  function operator(authorizationHeader: string | undefined) {
    return authenticatedAccount(options.db, options.env, authorizationHeader, "operator");
  }
}
