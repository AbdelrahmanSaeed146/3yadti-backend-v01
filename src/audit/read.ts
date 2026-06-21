import { sql } from "drizzle-orm";

import { hasPermission, requirePermission } from "../auth/permissions.js";
import type { Db } from "../db/client.js";
import { runWithTenant } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";

/* ============================================================
   Flow 9 · S5 — Audit log reader (P1.17, SET-02).

   Scope follows permission (04 acceptance):
     • audit.view_full (owner) — the FULL clinic trail, every
       actor, up to 24 months; an optional from/to window.
     • audit.view_today (manager + reception) — TODAY only
       (clinic-local), every actor.
     • audit.view_today + role 'doctor' — TODAY only, and only
       HER OWN actions.

   "The platform never acts invisibly": when platform staff act
   inside a clinic the row carries this clinic's tenant_id and a
   `platform.*` action, so it surfaces here as an `is_platform`
   entry. We read STRICTLY `tenant_id = clinic` (never the
   tenant-NULL platform-global rows the RLS policy would also
   expose) so one clinic never sees another's platform events.

   IP (named in P1.17) is NOT captured at write time today — the
   audit_logs table has no ip column and threading the request IP
   through every writer is a cross-cutting change, deferred to a
   dedicated audit-enrichment pass. We surface what is stored:
   time, actor, action, target, and the before/after metadata.
   ============================================================ */

const PERM_TODAY = "audit.view_today";
const PERM_FULL = "audit.view_full";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
// Owner retention horizon (P1.17 — "for 24 months").
const FULL_HISTORY_MONTHS = 24;

export type AuditFilters = {
  from?: string | undefined;
  to?: string | undefined;
  q?: string | undefined;
  limit?: number | undefined;
};

export type AuditEntry = {
  id: string;
  at: string;
  actorUserId: string | null;
  actorName: string | null;
  isPlatform: boolean;
  action: string;
  targetType: string;
  targetId: string | null;
  metadata: Record<string, unknown>;
};

export type AuditView = {
  scope: "full" | "today";
  ownOnly: boolean;
  range: { from: string; to: string };
  limit: number;
  entries: AuditEntry[];
  hasMore: boolean;
};

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] }).rows ?? [];
}

function assertDate(value: string | undefined, field: string): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (!DATE_RE.test(value)) {
    throw new ApiError(422, "validation_error", "A date must be YYYY-MM-DD", [{ field, reason: "invalid" }]);
  }
  return value;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.trunc(limit)));
}

/**
 * Read the audit log for `clinicId`, scoped by the caller's role. The floor
 * permission is `audit.view_today` (all four roles hold it); owners additionally
 * hold `audit.view_full`, which lifts the window to 24 months and shows every
 * actor. Doctors are restricted to their own actions today.
 */
export async function getAuditLog(db: Db, userId: string, clinicId: string, filters: AuditFilters): Promise<AuditView> {
  const ctx = await requirePermission(db, userId, clinicId, PERM_TODAY);

  return runWithTenant(db, clinicId, async (tx) => {
    const full = await hasPermission(tx, ctx.roleKey, PERM_FULL);
    const ownOnly = !full && ctx.roleKey === "doctor";

    // Clinic timezone — "today" and the 24-month horizon are clinic-local.
    const tzRows = rowsOf<{ timezone: string }>(
      await tx.execute(sql`SELECT timezone FROM tenants WHERE id = ${clinicId}::uuid LIMIT 1`),
    );
    if (!tzRows[0]) {
      throw new ApiError(404, "not_found", "Clinic not found");
    }
    const timezone = tzRows[0].timezone;

    const limit = clampLimit(filters.limit);

    // Resolve the effective window. Non-owners are forced to clinic-local TODAY
    // (any from/to they pass is ignored — the floor permission is today-only).
    let from: string;
    let to: string;
    if (full) {
      const reqFrom = assertDate(filters.from, "from");
      const reqTo = assertDate(filters.to, "to");
      if (reqFrom && reqTo && reqFrom > reqTo) {
        throw new ApiError(422, "validation_error", "`from` must not be after `to`", [{ field: "from", reason: "after_to" }]);
      }
      const bounds = rowsOf<{ floor: string; today: string }>(
        await tx.execute(sql`
          SELECT
            to_char((now() AT TIME ZONE ${timezone})::date - make_interval(months => ${FULL_HISTORY_MONTHS}), 'YYYY-MM-DD') AS floor,
            to_char((now() AT TIME ZONE ${timezone})::date, 'YYYY-MM-DD') AS today
        `),
      )[0];
      from = reqFrom ?? bounds?.floor ?? "1970-01-01";
      to = reqTo ?? bounds?.today ?? from;
    } else {
      const todayRow = rowsOf<{ today: string }>(
        await tx.execute(sql`SELECT to_char((now() AT TIME ZONE ${timezone})::date, 'YYYY-MM-DD') AS today`),
      )[0];
      from = todayRow?.today ?? "1970-01-01";
      to = from;
    }

    const localDate = sql`(al.created_at AT TIME ZONE ${timezone})::date`;
    const ownFilter = ownOnly ? sql`AND al.actor_user_id = ${userId}::uuid` : sql``;
    const searchTerm = (filters.q ?? "").trim();
    const searchFilter = searchTerm
      ? sql`AND (al.action ILIKE ${"%" + searchTerm + "%"} OR al.target_type ILIKE ${"%" + searchTerm + "%"} OR u.display_name ILIKE ${"%" + searchTerm + "%"})`
      : sql``;

    // Fetch limit+1 to know if more exist beyond the page (most-recent first).
    const rows = rowsOf<{
      id: string;
      created_at: string;
      actor_user_id: string | null;
      actor_name: string | null;
      is_platform_admin: boolean | null;
      action: string;
      target_type: string;
      target_id: string | null;
      metadata: Record<string, unknown> | null;
    }>(
      await tx.execute(sql`
        SELECT
          al.id,
          al.created_at,
          al.actor_user_id,
          u.display_name AS actor_name,
          u.is_platform_admin,
          al.action,
          al.target_type,
          al.target_id,
          al.metadata
        FROM audit_logs al
        LEFT JOIN users u ON u.id = al.actor_user_id
        WHERE al.tenant_id = ${clinicId}::uuid
          AND ${localDate} BETWEEN ${from}::date AND ${to}::date
          ${ownFilter}
          ${searchFilter}
        ORDER BY al.created_at DESC
        LIMIT ${limit + 1}
      `),
    );

    const hasMore = rows.length > limit;
    const entries: AuditEntry[] = rows.slice(0, limit).map((r) => ({
      id: r.id,
      at: new Date(r.created_at).toISOString(),
      actorUserId: r.actor_user_id,
      actorName: r.actor_name,
      // A platform actor, or a platform.* action, is the support/super-admin trail.
      isPlatform: Boolean(r.is_platform_admin) || r.action.startsWith("platform."),
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      metadata: (r.metadata ?? {}) as Record<string, unknown>,
    }));

    return { scope: full ? "full" : "today", ownOnly, range: { from, to }, limit, entries, hasMore };
  });
}

export function auditResponse(view: AuditView) {
  return {
    scope: view.scope,
    own_only: view.ownOnly,
    range: view.range,
    limit: view.limit,
    has_more: view.hasMore,
    entries: view.entries.map((e) => ({
      id: e.id,
      at: e.at,
      actor_user_id: e.actorUserId,
      actor_name: e.actorName,
      is_platform: e.isPlatform,
      action: e.action,
      target_type: e.targetType,
      target_id: e.targetId,
      metadata: e.metadata,
    })),
  };
}
