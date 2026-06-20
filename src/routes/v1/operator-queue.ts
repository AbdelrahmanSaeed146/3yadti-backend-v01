import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { streamSSE } from "hono/streaming";

import { authenticatedAccount } from "../../auth/service.js";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import {
  addDelayBroadcast,
  addWalkin,
  authorizeQueueStream,
  callNext,
  getDoctorQueue,
  markNoShow,
  markSeen,
  queueSignature,
  reorderQueue,
  setNotArrived,
  type QueueView,
} from "../../queue/service.js";

type OperatorQueueRouteOptions = {
  db: Db;
  env: Env;
};

const DoctorQueueParamsSchema = z.object({ clinic_id: z.string().uuid(), doctor_id: z.string().uuid() });
const SessionQueueParamsSchema = z.object({ clinic_id: z.string().uuid(), session_id: z.string().uuid() });
const EntryParamsSchema = z.object({ clinic_id: z.string().uuid(), entry_id: z.string().uuid() });

const ReorderSchema = z.object({ entry_id: z.string().uuid(), direction: z.enum(["earlier", "later"]) });
const NotArrivedSchema = z.object({ not_arrived: z.boolean().default(true) });
const WalkinSchema = z.object({
  name: z.string().min(1),
  phone: z.string().min(1),
  service_id: z.string().uuid(),
  skip_otp: z.boolean().default(false),
  placement: z.enum(["end", "gap", "pick"]).default("end"),
});

const QueueRowSchema = z.object({
  id: z.string().uuid(),
  ticket: z.string(),
  patient_name: z.string(),
  service_name: z.string(),
  state: z.enum(["waiting", "called", "in_consultation", "seen", "no_show", "cancelled"]),
  time: z.string(),
  source: z.enum(["online", "phone", "walkin"]),
  not_arrived: z.boolean(),
  phone: z.string().nullable(),
  unverified_phone: z.boolean(),
  dependent: z.boolean(),
});

const OverRunSchema = z
  .object({
    minutes: z.number().int(),
    waiting_count: z.number().int(),
    ticket: z.string(),
    entry_id: z.string().uuid(),
  })
  .nullable();

const QueueSchema = z.object({
  doctor_id: z.string().uuid(),
  doctor_name: z.string(),
  session_doctor_id: z.string().uuid().nullable(),
  branch_id: z.string().uuid().nullable(),
  status: z.enum(["not_started", "in_session", "closed"]),
  started_at: z.string().datetime().nullable(),
  business_date: z.string(),
  rows: z.array(QueueRowSchema),
  // P4.4 #6: present (non-null) only for reception + owner when the live
  // consultation is >= 30 min over its expected end.
  over_run: OverRunSchema,
});

const QueueResponseSchema = z.object({ queue: QueueSchema });

const getQueueRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/doctors/{doctor_id}/queue",
  tags: ["operator-queue"],
  request: { params: DoctorQueueParamsSchema },
  responses: { 200: { description: "A doctor's live queue (projection of canonical appointment state)", content: { "application/json": { schema: QueueResponseSchema } } } },
});

const callNextRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/sessions/{session_id}/queue/call-next",
  tags: ["operator-queue"],
  request: { params: SessionQueueParamsSchema },
  responses: { 200: { description: "Next patient seated or notified; the refreshed queue", content: { "application/json": { schema: QueueResponseSchema } } } },
});

const reorderRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/sessions/{session_id}/queue/reorder",
  tags: ["operator-queue"],
  request: { params: SessionQueueParamsSchema, body: { content: { "application/json": { schema: ReorderSchema } } } },
  responses: { 200: { description: "Queue reordered; the refreshed queue", content: { "application/json": { schema: QueueResponseSchema } } } },
});

const walkinRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/sessions/{session_id}/walk-ins",
  tags: ["operator-queue"],
  request: { params: SessionQueueParamsSchema, body: { content: { "application/json": { schema: WalkinSchema } } } },
  responses: { 200: { description: "Walk-in registered onto the live queue; the refreshed queue", content: { "application/json": { schema: QueueResponseSchema } } } },
});

const markSeenRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/queue-entries/{entry_id}/seen",
  tags: ["operator-queue"],
  request: { params: EntryParamsSchema },
  responses: { 200: { description: "Consultation finished (patient Seen); the refreshed queue", content: { "application/json": { schema: QueueResponseSchema } } } },
});

const markNoShowRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/queue-entries/{entry_id}/no-show",
  tags: ["operator-queue"],
  request: { params: EntryParamsSchema },
  responses: { 200: { description: "Patient marked no-show (free, no message); the refreshed queue", content: { "application/json": { schema: QueueResponseSchema } } } },
});

const notArrivedRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/queue-entries/{entry_id}/not-arrived",
  tags: ["operator-queue"],
  request: { params: EntryParamsSchema, body: { content: { "application/json": { schema: NotArrivedSchema } } } },
  responses: { 200: { description: "Not-arrived flag set (keeps the patient's place); the refreshed queue", content: { "application/json": { schema: QueueResponseSchema } } } },
});

const DelaySchema = z.object({ delay_minutes: z.number().int().min(1).max(240) });
const DelayResultSchema = z.object({
  delay_minutes: z.number(),
  affected_count: z.number(),
  messaged_count: z.number(),
  automation_enabled: z.boolean(),
  recipients: z.array(z.object({ name: z.string(), phone: z.string(), notified: z.boolean() })),
});

const delayBroadcastRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/sessions/{session_id}/delay-broadcast",
  tags: ["operator-queue"],
  request: { params: SessionQueueParamsSchema, body: { content: { "application/json": { schema: DelaySchema } } } },
  responses: { 200: { description: "Delay broadcast sent to waiting patients (verified phones; Free returns a call-them list)", content: { "application/json": { schema: DelayResultSchema } } } },
});

// SSE poll cadence + a per-connection lifetime cap so the client periodically
// reconnects (and re-authenticates) rather than holding a socket forever.
const STREAM_POLL_MS = 4000;
const STREAM_MAX_TICKS = 150; // ~10 minutes at 4s

export function createOperatorQueueRoute(options: OperatorQueueRouteOptions) {
  const route = new OpenAPIHono();

  route.openapi(getQueueRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const queue = await getDoctorQueue(options.db, account.user.id, params.clinic_id, params.doctor_id);
    return context.json({ queue: queueResponse(queue) });
  });

  route.openapi(callNextRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const queue = await callNext(options.db, account.user.id, params.clinic_id, params.session_id);
    return context.json({ queue: queueResponse(queue) });
  });

  route.openapi(reorderRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const queue = await reorderQueue(options.db, account.user.id, params.clinic_id, params.session_id, { entryId: payload.entry_id, direction: payload.direction });
    return context.json({ queue: queueResponse(queue) });
  });

  route.openapi(walkinRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const queue = await addWalkin(options.db, account.user.id, params.clinic_id, params.session_id, {
      name: payload.name,
      phone: payload.phone,
      serviceId: payload.service_id,
      skipOtp: payload.skip_otp,
      placement: payload.placement,
    });
    return context.json({ queue: queueResponse(queue) });
  });

  route.openapi(markSeenRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const queue = await markSeen(options.db, account.user.id, params.clinic_id, params.entry_id);
    return context.json({ queue: queueResponse(queue) });
  });

  route.openapi(markNoShowRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const queue = await markNoShow(options.db, account.user.id, params.clinic_id, params.entry_id);
    return context.json({ queue: queueResponse(queue) });
  });

  route.openapi(notArrivedRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const queue = await setNotArrived(options.db, account.user.id, params.clinic_id, params.entry_id, payload.not_arrived);
    return context.json({ queue: queueResponse(queue) });
  });

  route.openapi(delayBroadcastRoute, async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const params = context.req.valid("param");
    const payload = context.req.valid("json");
    const result = await addDelayBroadcast(options.db, account.user.id, params.clinic_id, params.session_id, payload.delay_minutes);
    return context.json({
      delay_minutes: result.delayMinutes,
      affected_count: result.affectedCount,
      messaged_count: result.messagedCount,
      automation_enabled: result.automationEnabled,
      recipients: result.recipients,
    });
  });

  // Live queue change stream (SSE). Registered as a plain GET (not an OpenAPI
  // JSON route) because it is a long-lived text/event-stream. The client uses a
  // fetch-reader with the Authorization header (so no token-in-URL) and falls
  // back to 60s polling on error. Each `change` carries the new signature; the
  // client refetches the board through the normal queue endpoint.
  route.get("/operator/clinics/:clinic_id/sessions/:session_id/queue/events", async (context) => {
    const account = await operatorAccount(options, context.req.header("Authorization"));
    const clinicId = context.req.param("clinic_id");
    const sessionId = context.req.param("session_id");
    const ctx = await authorizeQueueStream(options.db, account.user.id, clinicId, sessionId);

    return streamSSE(context, async (stream) => {
      await stream.writeSSE({ event: "ready", data: "ok" });
      let last = "";
      let ticks = 0;
      while (!stream.aborted && ticks < STREAM_MAX_TICKS) {
        const sig = await queueSignature(options.db, clinicId, sessionId, ctx.doctorId, ctx.timezone, ctx.businessDate);
        if (sig !== last) {
          last = sig;
          await stream.writeSSE({ event: "change", data: sig });
        } else {
          await stream.writeSSE({ event: "ping", data: "1" });
        }
        ticks += 1;
        await stream.sleep(STREAM_POLL_MS);
      }
    });
  });

  return route;
}

function operatorAccount(options: OperatorQueueRouteOptions, authorizationHeader: string | undefined) {
  return authenticatedAccount(options.db, options.env, authorizationHeader, "operator");
}

function queueResponse(queue: QueueView) {
  return {
    doctor_id: queue.doctorId,
    doctor_name: queue.doctorName,
    session_doctor_id: queue.sessionDoctorId,
    branch_id: queue.branchId,
    status: queue.status,
    started_at: queue.startedAt,
    business_date: queue.businessDate,
    over_run: queue.overRun
      ? {
          minutes: queue.overRun.minutes,
          waiting_count: queue.overRun.waitingCount,
          ticket: queue.overRun.ticket,
          entry_id: queue.overRun.entryId,
        }
      : null,
    rows: queue.rows.map((row) => ({
      id: row.id,
      ticket: row.ticket,
      patient_name: row.patientName,
      service_name: row.serviceName,
      state: row.state,
      time: row.time,
      source: row.source,
      not_arrived: row.notArrived,
      phone: row.phone,
      unverified_phone: row.unverifiedPhone,
      dependent: row.dependent,
    })),
  };
}
