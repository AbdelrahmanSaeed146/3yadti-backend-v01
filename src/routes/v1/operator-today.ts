import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import { authenticatedAccount } from "../../auth/service.js";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import { closeSession, forceCloseSession, getCurrentSessions, getTodayBoard, startSession } from "../../sessions/service.js";

type OperatorTodayRouteOptions = {
  db: Db;
  env: Env;
};

const ClinicParamsSchema = z.object({ clinic_id: z.string().uuid() });
const SessionParamsSchema = ClinicParamsSchema.extend({ session_id: z.string().uuid() });

const StartSessionSchema = z.object({
  doctor_id: z.string().uuid(),
  branch_id: z.string().uuid(),
});

const SessionDoctorSchema = z.object({
  id: z.string().uuid(),
  clinic_session_id: z.string().uuid(),
  doctor_id: z.string().uuid(),
  status: z.string(),
  started_by_user_id: z.string().uuid().nullable(),
  started_at: z.string().datetime(),
  closed_by_user_id: z.string().uuid().nullable(),
  closed_at: z.string().datetime().nullable(),
  close_reason: z.string().nullable(),
});

const TodaySchema = z.object({
  business_date: z.string(),
  timezone: z.string(),
  stats: z.object({
    bookings: z.number(),
    checked_in: z.number(),
    seen: z.number(),
    no_show: z.number(),
    waitlist: z.number(),
  }),
  doctors: z.array(
    z.object({
      doctor_id: z.string().uuid(),
      name: z.string(),
      specialty: z.string(),
      status: z.enum(["not_started", "in_session", "closed"]),
      session_doctor_id: z.string().uuid().nullable(),
      started_at: z.string().datetime().nullable(),
      total: z.number(),
      seen: z.number(),
      waiting: z.number(),
      no_show: z.number(),
    }),
  ),
});

const CurrentSessionSchema = z.object({
  id: z.string().uuid(),
  clinic_session_id: z.string().uuid(),
  doctor_id: z.string().uuid(),
  doctor_name: z.string(),
  branch_id: z.string().uuid(),
  status: z.string(),
  started_by_user_id: z.string().uuid().nullable(),
  started_at: z.string().datetime(),
  closed_at: z.string().datetime().nullable(),
  close_reason: z.string().nullable(),
});

const getTodayRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/today",
  tags: ["operator-today"],
  request: { params: ClinicParamsSchema },
  responses: { 200: { description: "Today board (stats + per-doctor session status)", content: { "application/json": { schema: z.object({ today: TodaySchema }) } } } },
});

const getCurrentSessionsRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/sessions/current",
  tags: ["operator-today"],
  request: { params: ClinicParamsSchema },
  responses: { 200: { description: "Today's doctor sessions", content: { "application/json": { schema: z.object({ business_date: z.string(), sessions: z.array(CurrentSessionSchema) }) } } } },
});

const startSessionRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/sessions",
  tags: ["operator-today"],
  request: { params: ClinicParamsSchema, body: { content: { "application/json": { schema: StartSessionSchema } } } },
  responses: { 201: { description: "Clinic session started for the doctor", content: { "application/json": { schema: z.object({ session: SessionDoctorSchema }) } } } },
});

const closeSessionRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/sessions/{session_id}/close",
  tags: ["operator-today"],
  request: { params: SessionParamsSchema },
  responses: { 200: { description: "Clinic session closed", content: { "application/json": { schema: z.object({ session: SessionDoctorSchema }) } } } },
});

const forceCloseSessionRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/sessions/{session_id}/force-close",
  tags: ["operator-today"],
  request: { params: SessionParamsSchema },
  responses: { 200: { description: "Clinic session force-closed; remaining bookings cancelled", content: { "application/json": { schema: z.object({ session: SessionDoctorSchema, cancelled_count: z.number() }) } } } },
});

export function createOperatorTodayRoute(options: OperatorTodayRouteOptions) {
  const route = new OpenAPIHono();

  route.openapi(getTodayRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const today = await getTodayBoard(options.db, account.user.id, params.clinic_id);
    return context.json({ today: todayResponse(today) });
  });

  route.openapi(getCurrentSessionsRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const result = await getCurrentSessions(options.db, account.user.id, params.clinic_id);
    return context.json({ business_date: result.businessDate, sessions: result.sessions.map(currentSessionResponse) });
  });

  route.openapi(startSessionRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const session = await startSession(options.db, account.user.id, params.clinic_id, { doctorId: payload.doctor_id, branchId: payload.branch_id });
    return context.json({ session: sessionResponse(session) }, 201);
  });

  route.openapi(closeSessionRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const session = await closeSession(options.db, account.user.id, params.clinic_id, params.session_id);
    return context.json({ session: sessionResponse(session) });
  });

  route.openapi(forceCloseSessionRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const result = await forceCloseSession(options.db, account.user.id, params.clinic_id, params.session_id);
    return context.json({ session: sessionResponse(result.sessionDoctor), cancelled_count: result.cancelledCount });
  });

  return route;
}

function operatorAccount(options: OperatorTodayRouteOptions, authorizationHeader: string | undefined) {
  return authenticatedAccount(options.db, options.env, authorizationHeader, "operator");
}

function todayResponse(today: Awaited<ReturnType<typeof getTodayBoard>>) {
  return {
    business_date: today.businessDate,
    timezone: today.timezone,
    stats: {
      bookings: today.stats.bookings,
      checked_in: today.stats.checkedIn,
      seen: today.stats.seen,
      no_show: today.stats.noShow,
      waitlist: today.stats.waitlist,
    },
    doctors: today.doctors.map((doctor) => ({
      doctor_id: doctor.doctorId,
      name: doctor.name,
      specialty: doctor.specialty,
      status: doctor.status as "not_started" | "in_session" | "closed",
      session_doctor_id: doctor.sessionDoctorId,
      started_at: doctor.startedAt,
      total: doctor.total,
      seen: doctor.seen,
      waiting: doctor.waiting,
      no_show: doctor.noShow,
    })),
  };
}

function currentSessionResponse(session: Awaited<ReturnType<typeof getCurrentSessions>>["sessions"][number]) {
  return {
    id: session.id,
    clinic_session_id: session.clinicSessionId,
    doctor_id: session.doctorId,
    doctor_name: session.doctorName,
    branch_id: session.branchId,
    status: session.status,
    started_by_user_id: session.startedByUserId,
    started_at: session.startedAt,
    closed_at: session.closedAt,
    close_reason: session.closeReason,
  };
}

function sessionResponse(session: Awaited<ReturnType<typeof startSession>>) {
  return {
    id: session.id,
    clinic_session_id: session.clinicSessionId,
    doctor_id: session.doctorId,
    status: session.status,
    started_by_user_id: session.startedByUserId,
    started_at: session.startedAt,
    closed_by_user_id: session.closedByUserId,
    closed_at: session.closedAt,
    close_reason: session.closeReason,
  };
}
