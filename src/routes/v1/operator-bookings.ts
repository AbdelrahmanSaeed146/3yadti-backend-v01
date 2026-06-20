import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import { authenticatedAccount } from "../../auth/service.js";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import {
  cancelBooking,
  checkInBooking,
  getBookingDetail,
  getDoctorSlots,
  listBookings,
  reassignBooking,
  rescheduleBooking,
} from "../../bookings/service.js";

type OperatorBookingsRouteOptions = {
  db: Db;
  env: Env;
};

const ClinicParamsSchema = z.object({ clinic_id: z.string().uuid() });
const BookingParamsSchema = ClinicParamsSchema.extend({ booking_id: z.string().uuid() });
const DoctorParamsSchema = ClinicParamsSchema.extend({ doctor_id: z.string().uuid() });

const BookingStateSchema = z.enum(["confirmed", "awaiting_confirm", "checked_in", "in_consultation", "seen", "no_show", "cancelled"]);

const BookingsQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  doctor_id: z.string().uuid().optional(),
  status: BookingStateSchema.optional(),
  search: z.string().optional(),
});

const BookingSchema = z.object({
  id: z.string().uuid(),
  ref: z.string(),
  patient_id: z.string().uuid(),
  patient_name: z.string(),
  phone: z.string().nullable(),
  doctor_id: z.string().uuid(),
  doctor_name: z.string(),
  service_id: z.string().uuid(),
  service_name: z.string(),
  price_egp: z.number().nullable(),
  date: z.string(),
  time: z.string(),
  starts_at: z.string().datetime(),
  ends_at: z.string().datetime(),
  state: BookingStateSchema,
  source: z.enum(["online", "phone", "walkin"]),
  note_to_doctor: z.string().nullable(),
  dependent: z.boolean(),
  reminders_off: z.boolean(),
});

const PatientTouchSchema = z.object({ messaged: z.boolean(), credit_cost: z.number(), automation_enabled: z.boolean() });

const SlotSchema = z.object({
  branch_id: z.string().uuid(),
  starts_at: z.string().datetime(),
  ends_at: z.string().datetime(),
  time_label: z.string(),
  state: z.enum(["free", "taken", "held"]),
});

const listBookingsRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/bookings",
  tags: ["operator-bookings"],
  request: { params: ClinicParamsSchema, query: BookingsQuerySchema },
  responses: {
    200: {
      description: "Bookings across the horizon (day/week window, or a name/phone search that spans all days)",
      content: { "application/json": { schema: z.object({ bookings: z.array(BookingSchema), can_see_phone: z.boolean() }) } },
    },
  },
});

const getBookingRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/bookings/{booking_id}",
  tags: ["operator-bookings"],
  request: { params: BookingParamsSchema },
  responses: { 200: { description: "Booking detail (OPR-08)", content: { "application/json": { schema: z.object({ booking: BookingSchema }) } } } },
});

const checkInRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/bookings/{booking_id}/check-in",
  tags: ["operator-bookings"],
  request: { params: BookingParamsSchema },
  responses: { 200: { description: "Booking checked in (silent — no patient message)", content: { "application/json": { schema: z.object({ booking: BookingSchema }) } } } },
});

const cancelRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/bookings/{booking_id}/cancel",
  tags: ["operator-bookings"],
  request: { params: BookingParamsSchema },
  responses: { 200: { description: "Booking cancelled by clinic (one patient-touch message)", content: { "application/json": { schema: z.object({ booking: BookingSchema, patient_touch: PatientTouchSchema }) } } } },
});

const rescheduleRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/bookings/{booking_id}/reschedule",
  tags: ["operator-bookings"],
  request: { params: BookingParamsSchema, body: { content: { "application/json": { schema: z.object({ starts_at: z.string().datetime() }) } } } },
  responses: { 200: { description: "Booking rescheduled (one patient-touch message)", content: { "application/json": { schema: z.object({ booking: BookingSchema, patient_touch: PatientTouchSchema }) } } } },
});

const reassignRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/bookings/{booking_id}/reassign",
  tags: ["operator-bookings"],
  request: { params: BookingParamsSchema, body: { content: { "application/json": { schema: z.object({ doctor_id: z.string().uuid() }) } } } },
  responses: { 200: { description: "Booking reassigned to another doctor (one patient-touch message)", content: { "application/json": { schema: z.object({ booking: BookingSchema, patient_touch: PatientTouchSchema }) } } } },
});

const doctorSlotsRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/doctors/{doctor_id}/slots",
  tags: ["operator-bookings"],
  request: {
    params: DoctorParamsSchema,
    query: z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), service_id: z.string().uuid().optional() }),
  },
  responses: { 200: { description: "Bookable slots for the doctor on the day (reschedule picker)", content: { "application/json": { schema: z.object({ day: z.string(), slots: z.array(SlotSchema) }) } } } },
});

export function createOperatorBookingsRoute(options: OperatorBookingsRouteOptions) {
  const route = new OpenAPIHono();

  route.openapi(listBookingsRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const query = context.req.valid("query");
    const result = await listBookings(options.db, account.user.id, params.clinic_id, {
      from: query.from,
      to: query.to,
      doctorId: query.doctor_id,
      status: query.status,
      search: query.search,
    });
    return context.json(result);
  });

  route.openapi(getBookingRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const booking = await getBookingDetail(options.db, account.user.id, params.clinic_id, params.booking_id);
    return context.json({ booking });
  });

  route.openapi(checkInRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const result = await checkInBooking(options.db, account.user.id, params.clinic_id, params.booking_id);
    return context.json(result);
  });

  route.openapi(cancelRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const result = await cancelBooking(options.db, account.user.id, params.clinic_id, params.booking_id);
    return context.json(result);
  });

  route.openapi(rescheduleRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const result = await rescheduleBooking(options.db, account.user.id, params.clinic_id, params.booking_id, body.starts_at);
    return context.json(result);
  });

  route.openapi(reassignRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const body = context.req.valid("json");
    const result = await reassignBooking(options.db, account.user.id, params.clinic_id, params.booking_id, body.doctor_id);
    return context.json(result);
  });

  route.openapi(doctorSlotsRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const query = context.req.valid("query");
    const result = await getDoctorSlots(options.db, account.user.id, params.clinic_id, params.doctor_id, { day: query.day, serviceId: query.service_id });
    return context.json(result);
  });

  return route;

  function operator(authorizationHeader: string | undefined) {
    return authenticatedAccount(options.db, options.env, authorizationHeader, "operator");
  }
}
