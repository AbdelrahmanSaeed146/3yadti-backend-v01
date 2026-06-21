import { and, desc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Db } from "../db/client.js";
import { doctors, operatorRequests, users } from "../db/schema.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { hasPermission, requirePermission, withPermission } from "../auth/permissions.js";
import { writeAuditLog } from "../audit/service.js";
import { getRequestContext } from "../http/middleware/request-context.js";
import { type AvailabilityChangeRequestPayload, executeAvailabilityChangeRequestInTx } from "../schedule/service.js";
import { ApiError } from "../http/errors.js";

/* ============================================================
   The Requests inbox (TM-02) — the owner/manager side of every
   "someone below needs someone above" escalation.

   A lower-permission actor (today: a doctor changing a BOOKED
   date, Flow 6) raises an `operator_requests` row. Owner/manager
   (`availability.manage_any`) EXECUTE it through the SAME cost
   machinery as a direct bulk action, or DECLINE with a mandatory
   note. Both the requester and the executor are audit-logged.

   Gates:
     · list   → appointment.view (every member; non-executors see
                only their OWN raised requests + outcomes)
     · execute/decline → availability.manage_any (owner + manager)
   ============================================================ */

const PERM_VIEW = "appointment.view";
const PERM_MANAGE_ANY = "availability.manage_any";
// Only `pending` requests can be acted on; the rest are terminal.
const RESOLVED_STATES = ["executed", "declined", "cancelled", "stale"];

function currentRequestId(): string {
  return getRequestContext()?.requestId ?? "system";
}

export interface OperatorRequestSummary {
  id: string;
  type: string;
  status: string;
  requestedByUserId: string | null;
  requestedByName: string | null;
  doctorId: string | null;
  doctorName: string | null;
  affectedCount: number;
  reason: string | null;
  payload: Record<string, unknown>;
  resolution: string | null;
  resolvedByUserId: string | null;
  resolvedByName: string | null;
  resolvedAt: string | null;
  lastPingedAt: string | null;
  createdAt: string;
  isMine: boolean;
}

export interface ExecuteResult {
  status: "executed";
  requestId: string;
  affected: number;
  cancelled: number;
  messaged: number;
  manual: number;
}

/**
 * TM-02 list. Owner/manager see every request in the clinic (pending +
 * resolved history); reception/doctor see only the requests THEY raised
 * (own-scoped, like the audit log). Newest first — the frontend splits
 * pending vs resolved.
 */
export async function listRequests(db: Db, userId: string, clinicId: string): Promise<OperatorRequestSummary[]> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_VIEW);

  return runWithTenant(db, clinicId, async (tx) => {
    const canManageAny = await hasPermission(tx, roleKey, PERM_MANAGE_ANY);
    const requester = alias(users, "requester");
    const resolver = alias(users, "resolver");

    const rows = await tx
      .select({
        id: operatorRequests.id,
        type: operatorRequests.type,
        status: operatorRequests.status,
        requestedByUserId: operatorRequests.requestedByUserId,
        requestedByName: requester.displayName,
        doctorId: operatorRequests.doctorId,
        doctorName: doctors.displayName,
        payload: operatorRequests.payload,
        costPreview: operatorRequests.costPreview,
        resolution: operatorRequests.resolution,
        resolvedByUserId: operatorRequests.resolvedByUserId,
        resolvedByName: resolver.displayName,
        resolvedAt: operatorRequests.resolvedAt,
        lastPingedAt: operatorRequests.lastPingedAt,
        createdAt: operatorRequests.createdAt,
      })
      .from(operatorRequests)
      .leftJoin(requester, eq(requester.id, operatorRequests.requestedByUserId))
      .leftJoin(resolver, eq(resolver.id, operatorRequests.resolvedByUserId))
      .leftJoin(doctors, eq(doctors.id, operatorRequests.doctorId))
      .where(canManageAny ? undefined : eq(operatorRequests.requestedByUserId, userId))
      .orderBy(desc(operatorRequests.createdAt));

    return rows.map((r) => {
      const payload = (r.payload ?? {}) as Record<string, unknown>;
      const cost = (r.costPreview ?? null) as { affected?: number } | null;
      const affectedIds = Array.isArray(payload.affectedBookingIds) ? (payload.affectedBookingIds as unknown[]).length : 0;
      return {
        id: r.id,
        type: r.type,
        status: r.status,
        requestedByUserId: r.requestedByUserId,
        requestedByName: r.requestedByName ?? null,
        doctorId: r.doctorId,
        doctorName: r.doctorName ?? null,
        affectedCount: cost?.affected ?? affectedIds,
        reason: typeof payload.reason === "string" ? payload.reason : null,
        payload,
        resolution: r.resolution,
        resolvedByUserId: r.resolvedByUserId,
        resolvedByName: r.resolvedByName ?? null,
        resolvedAt: r.resolvedAt ? r.resolvedAt.toISOString() : null,
        lastPingedAt: r.lastPingedAt ? r.lastPingedAt.toISOString() : null,
        createdAt: r.createdAt.toISOString(),
        isMine: r.requestedByUserId === userId,
      };
    });
  });
}

/**
 * TM-02 execute — owner/manager. Replays the request through the same cost
 * machinery as a direct bulk action and records the outcome. Idempotency: a
 * non-pending request returns 409 (already resolved). `notify` defaults true;
 * opted-out patients are left for a manual call inside the machinery.
 */
export async function executeRequest(
  db: Db,
  userId: string,
  clinicId: string,
  requestId: string,
  opts: { notify?: boolean | undefined },
): Promise<ExecuteResult> {
  return withPermission(db, userId, clinicId, PERM_MANAGE_ANY, async (tx, ctx) => {
    const req = await loadRequest(tx, clinicId, requestId);
    assertPending(req.status);

    let summary: { affected: number; cancelled: number; messaged: number; manual: number };
    if (req.type === "availability_change") {
      if (!req.doctorId) {
        throw new ApiError(422, "validation_error", "This request is missing its doctor and cannot be executed.");
      }
      const result = await executeAvailabilityChangeRequestInTx(
        tx,
        clinicId,
        ctx.userId,
        req.doctorId,
        req.payload as AvailabilityChangeRequestPayload,
        opts.notify ?? true,
      );
      summary = { affected: result.affected, cancelled: result.cancelled, messaged: result.messaged, manual: result.manual };
    } else {
      throw new ApiError(422, "validation_error", `Requests of type "${req.type}" cannot be executed yet.`);
    }

    const resolution = `executed · ${summary.cancelled} cancelled · ${summary.messaged} messaged · ${summary.manual} to call`;
    await tx
      .update(operatorRequests)
      .set({ status: "executed", resolution, resolvedByUserId: ctx.userId, resolvedAt: new Date(), updatedAt: new Date() })
      .where(eq(operatorRequests.id, requestId));

    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: ctx.userId,
      action: "request.execute",
      targetType: "operator_request",
      targetId: requestId,
      requestId: currentRequestId(),
      metadata: { type: req.type, requesterUserId: req.requestedByUserId, doctorId: req.doctorId, ...summary },
    });

    return { status: "executed", requestId, ...summary };
  });
}

/**
 * TM-02 decline (M-DECLINE) — owner/manager. A note is mandatory; it returns to
 * the requester. No money, no patient touch. 409 if already resolved.
 */
export async function declineRequest(
  db: Db,
  userId: string,
  clinicId: string,
  requestId: string,
  opts: { note: string },
): Promise<{ status: "declined"; requestId: string }> {
  const note = (opts.note ?? "").trim();
  if (!note) {
    throw new ApiError(422, "validation_error", "Add a note so the requester knows why.", [{ field: "note", reason: "required" }]);
  }

  return withPermission(db, userId, clinicId, PERM_MANAGE_ANY, async (tx, ctx) => {
    const req = await loadRequest(tx, clinicId, requestId);
    assertPending(req.status);

    await tx
      .update(operatorRequests)
      .set({ status: "declined", resolution: note, resolvedByUserId: ctx.userId, resolvedAt: new Date(), updatedAt: new Date() })
      .where(eq(operatorRequests.id, requestId));

    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: ctx.userId,
      action: "request.decline",
      targetType: "operator_request",
      targetId: requestId,
      requestId: currentRequestId(),
      metadata: { type: req.type, requesterUserId: req.requestedByUserId, note },
    });

    return { status: "declined", requestId };
  });
}

// ---- internals -------------------------------------------------------------

async function loadRequest(tx: DbTransaction, clinicId: string, requestId: string) {
  const rows = await tx
    .select({
      id: operatorRequests.id,
      type: operatorRequests.type,
      status: operatorRequests.status,
      requestedByUserId: operatorRequests.requestedByUserId,
      doctorId: operatorRequests.doctorId,
      payload: operatorRequests.payload,
    })
    .from(operatorRequests)
    .where(and(eq(operatorRequests.id, requestId), eq(operatorRequests.tenantId, clinicId)))
    .limit(1);
  const req = rows[0];
  if (!req) {
    throw new ApiError(404, "not_found", "Request not found");
  }
  return req;
}

function assertPending(status: string): void {
  if (RESOLVED_STATES.includes(status)) {
    throw new ApiError(409, "conflict", "This request has already been resolved.");
  }
}
