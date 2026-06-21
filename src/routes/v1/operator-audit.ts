import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

import { auditResponse, getAuditLog } from "../../audit/read.js";
import { authenticatedAccount } from "../../auth/service.js";
import { generateClinicExport, requestExportOtp } from "../../exports/service.js";
import type { Env } from "../../config/env.js";
import type { Db } from "../../db/client.js";
import { ApiError } from "../../http/errors.js";

/* ============================================================
   Flow 9 · S5 — operator audit + data-export routes.

   GET  /operator/clinics/{id}/audit?from&to&q&limit
     • role-scoped audit read (P1.17): owner full 24-month / every
       actor; manager + reception today / every actor; doctor today
       / own only. audit.view_today is the floor (all roles); the
       owner's audit.view_full lifts the window. Cross-tenant 404.

   POST /operator/clinics/{id}/export/challenge   { }
     • fresh OTP to the owner's phone (data_export hot action).
   POST /operator/clinics/{id}/export             { challenge_id, code }
     • owner-only, OTP-gated full clinic archive (JSON download);
       audited + founder-notified. A plain route — returns a file.
   ============================================================ */

type OperatorAuditRouteOptions = { db: Db; env: Env };

const ClinicParamsSchema = z.object({ clinic_id: z.string().uuid() });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// from/to validated by the service (uniform 422); limit coerced + clamped there.
const AuditQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  q: z.string().optional(),
  limit: z.coerce.number().int().positive().optional(),
});

const AuditEntrySchema = z.object({
  id: z.string(),
  at: z.string(),
  actor_user_id: z.string().nullable(),
  actor_name: z.string().nullable(),
  is_platform: z.boolean(),
  action: z.string(),
  target_type: z.string(),
  target_id: z.string().nullable(),
  metadata: z.record(z.unknown()),
});

const AuditBody = z.object({
  audit: z.object({
    scope: z.enum(["full", "today"]),
    own_only: z.boolean(),
    range: z.object({ from: z.string(), to: z.string() }),
    limit: z.number(),
    has_more: z.boolean(),
    entries: z.array(AuditEntrySchema),
  }),
});

const ChallengeSchema = z.object({
  challenge_id: z.string(),
  expires_at: z.string(),
  delivery: z.object({ mode: z.literal("ledger"), dev_code: z.string().optional() }),
});

const getAuditRoute = createRoute({
  method: "get",
  path: "/operator/clinics/{clinic_id}/audit",
  tags: ["operator"],
  request: { params: ClinicParamsSchema, query: AuditQuerySchema },
  responses: {
    200: { description: "Role-scoped audit log entries", content: { "application/json": { schema: AuditBody } } },
  },
});

const exportChallengeRoute = createRoute({
  method: "post",
  path: "/operator/clinics/{clinic_id}/export/challenge",
  tags: ["operator"],
  request: { params: ClinicParamsSchema },
  responses: {
    200: { description: "Fresh export OTP issued to the owner's phone (simulated delivery)", content: { "application/json": { schema: ChallengeSchema } } },
  },
});

export function createOperatorAuditRoute(options: OperatorAuditRouteOptions) {
  const route = new OpenAPIHono();

  route.openapi(getAuditRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const query = context.req.valid("query");
    const view = await getAuditLog(options.db, account.user.id, params.clinic_id, {
      from: query.from,
      to: query.to,
      q: query.q,
      limit: query.limit,
    });
    return context.json({ audit: auditResponse(view) });
  });

  route.openapi(exportChallengeRoute, async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const params = context.req.valid("param");
    const challenge = await requestExportOtp(options.db, options.env, account.user.id, params.clinic_id, account.user.phoneE164);
    return context.json({
      challenge_id: challenge.challengeId,
      expires_at: challenge.expiresAt.toISOString(),
      delivery: "devCode" in challenge.delivery ? { mode: challenge.delivery.mode, dev_code: challenge.delivery.devCode } : { mode: challenge.delivery.mode },
    });
  });

  // The export download — a plain POST (not an OpenAPI JSON route) because it
  // returns a file attachment, and the OTP code travels in the body (never a
  // URL/log). The client fetches it and saves the blob.
  route.post("/operator/clinics/:clinic_id/export", async (context) => {
    const account = await operator(context.req.header("Authorization"));
    const clinicId = context.req.param("clinic_id");
    if (!UUID_RE.test(clinicId)) {
      throw new ApiError(404, "not_found", "Clinic not found");
    }

    let body: { challenge_id?: unknown; code?: unknown };
    try {
      body = await context.req.json();
    } catch {
      throw new ApiError(422, "validation_error", "A JSON body is required", [{ field: "body", reason: "invalid" }]);
    }
    const challengeId = body?.challenge_id;
    const code = body?.code;
    if (typeof challengeId !== "string" || !UUID_RE.test(challengeId)) {
      throw new ApiError(422, "validation_error", "challenge_id must be a UUID", [{ field: "challenge_id", reason: "invalid" }]);
    }
    if (typeof code !== "string" || code.length < 1) {
      throw new ApiError(422, "validation_error", "code is required", [{ field: "code", reason: "required" }]);
    }

    const result = await generateClinicExport(
      options.db,
      options.env,
      { id: account.user.id, phoneE164: account.user.phoneE164 },
      clinicId,
      { challengeId, code },
    );
    return context.body(JSON.stringify(result.archive, null, 2), 200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${result.filename}"`,
      "Cache-Control": "no-store",
    });
  });

  function operator(authorizationHeader: string | undefined) {
    return authenticatedAccount(options.db, options.env, authorizationHeader, "operator");
  }

  return route;
}
