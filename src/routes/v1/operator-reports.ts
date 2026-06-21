import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import { authenticatedAccount } from "../../auth/service.js";
import { getReports, getReportsForExport, reportsCsv, reportsResponse } from "../../reports/service.js";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import { ApiError } from "../../http/errors.js";

/* ============================================================
   Flow 9 · S4 — operator reports routes (MNY-02).

   GET  /operator/clinics/{id}/reports[.csv]?from&to&doctor_id
   • the seven reports (date-range + per-doctor filter) on screen,
     and a CSV export. Pro+ tier gate (403 package_limit:reports
     for Free/Starter). reports.view reads; reports.export exports;
     reception + doctors never see reports (403). Cross-tenant 404.
   ============================================================ */

type OperatorReportsRouteOptions = { db: Db; env: Env };

const ClinicParamsSchema = z.object({ clinic_id: z.string().uuid() });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// from/to are validated by the service (→ a uniform 422 `validation_error`,
// matching the HTTP error contract); doctor_id stays a zod uuid so the service
// never casts a malformed value.
const ReportsQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  doctor_id: z.string().uuid().optional(),
});

const CreditCategorySchema = z.object({
  category: z.string(),
  weight: z.number(),
  count: z.number(),
  credits: z.number(),
});

const ReportsSchema = z.object({
  range: z.object({ from: z.string(), to: z.string() }),
  doctor_id: z.string().nullable(),
  doctors: z.array(z.object({ id: z.string(), name: z.string() })),
  bookings: z.object({
    total: z.number(),
    by_source: z.object({ online: z.number(), phone: z.number(), walkin: z.number() }),
    by_outcome: z.object({ seen: z.number(), no_show: z.number(), cancelled: z.number(), upcoming: z.number() }),
  }),
  no_shows: z.object({ no_shows: z.number(), cancellations: z.number(), repeat_no_show_patients: z.number() }),
  patients: z.object({ active: z.number(), new: z.number(), returning: z.number(), opt_ins: z.number() }),
  income: z.object({ estimated_egp: z.number(), completed_visits: z.number() }),
  credits: z.object({ used: z.number(), by_category: z.array(CreditCategorySchema) }),
  reviews: z.object({
    count: z.number(),
    avg_doctor: z.number().nullable(),
    avg_clinic: z.number().nullable(),
    avg_overall: z.number().nullable(),
  }),
  operations: z.object({
    avg_wait_minutes: z.number().nullable(),
    avg_consultation_minutes: z.number().nullable(),
    delay_broadcasts: z.number(),
    completed_consultations: z.number(),
  }),
});

const ReportsBody = z.object({ reports: ReportsSchema });

const getReportsRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/reports",
  tags: ["operator"],
  request: { params: ClinicParamsSchema, query: ReportsQuerySchema },
  responses: {
    200: {
      description: "The seven clinic reports for the window (Pro+; reports.view → owner + manager)",
      content: { "application/json": { schema: ReportsBody } },
    },
  },
});

export function createOperatorReportsRoute(options: OperatorReportsRouteOptions) {
  const route = new OpenAPIHono();

  route.openapi(getReportsRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const query = context.req.valid("query");
    const view = await getReports(options.db, account.user.id, params.clinic_id, {
      from: query.from,
      to: query.to,
      doctorId: query.doctor_id ?? null,
    });
    return context.json({ reports: reportsResponse(view) });
  });

  // CSV export — a plain GET (not an OpenAPI JSON route) because it returns
  // text/csv. The client fetches it with the Authorization header and saves the
  // blob. Guarded by reports.export (+ Pro+) — the real export boundary.
  route.get("/operator/clinics/:clinic_id/reports.csv", async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const clinicId = context.req.param("clinic_id");
    if (!UUID_RE.test(clinicId)) {
      throw new ApiError(404, "not_found", "Clinic not found");
    }
    const doctorId = context.req.query("doctor_id");
    if (doctorId !== undefined && !UUID_RE.test(doctorId)) {
      throw new ApiError(422, "validation_error", "doctor_id must be a UUID", [{ field: "doctor_id", reason: "invalid" }]);
    }
    const locale = context.req.query("locale") === "ar" ? "ar" : "en";

    const view = await getReportsForExport(options.db, account.user.id, clinicId, {
      from: context.req.query("from"),
      to: context.req.query("to"),
      doctorId: doctorId ?? null,
    });
    const csv = reportsCsv(view, locale);
    const filename = `3yadti-report-${view.range.from}_${view.range.to}.csv`;
    return context.body(csv, 200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    });
  });

  function operator(authorizationHeader: string | undefined) {
    return authenticatedAccount(options.db, options.env, authorizationHeader, "operator");
  }

  return route;
}
