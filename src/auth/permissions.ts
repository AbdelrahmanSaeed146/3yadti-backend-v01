import { and, eq } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { clinicMemberships, rolePermissions } from "../db/schema.js";
import { runWithTenant, runWithUser, type DbTransaction } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";

/**
 * RBAC permission gate (Flow 5+). The seeded `role_permissions` catalog is now
 * the runtime source of truth for "may this role do X" — replacing the
 * hardcoded owner/manager role-key checks used by earlier flows.
 *
 * The membership read runs under `runWithUser` (the `clinic_memberships`
 * user-context SELECT policy lets a user see their own memberships across
 * tenants). `role_permissions` is a global catalog (no RLS), so it is readable
 * in the same transaction.
 *
 * Catalog "own" scopes (e.g. a doctor acting only on her own queue/session)
 * mean the role HOLDS the permission; the ownership check (this doctor owns
 * this session) is layered on top in the calling service — RBAC answers "may
 * this role", ownership answers "may this row".
 */

export interface ClinicPermission {
  roleKey: string;
  userId: string;
}

/** True when `roleKey` is granted `permissionKey` in the seeded catalog. */
export async function hasPermission(tx: DbTransaction, roleKey: string, permissionKey: string): Promise<boolean> {
  const rows = await tx
    .select({ permissionKey: rolePermissions.permissionKey })
    .from(rolePermissions)
    .where(and(eq(rolePermissions.roleKey, roleKey), eq(rolePermissions.permissionKey, permissionKey)))
    .limit(1);

  return rows.length > 0;
}

/**
 * Resolve the caller's active membership for the clinic and assert it grants
 * `permissionKey`. Returns the resolved role for downstream ownership checks.
 * Throws 404 for non-members (never reveal a clinic the caller can't touch)
 * and 403 when the role lacks the permission.
 */
export async function requirePermission(db: Db, userId: string, clinicId: string, permissionKey: string): Promise<ClinicPermission> {
  return runWithUser(db, userId, async (tx) => {
    const memberships = await tx
      .select({ roleKey: clinicMemberships.roleKey })
      .from(clinicMemberships)
      .where(and(eq(clinicMemberships.tenantId, clinicId), eq(clinicMemberships.userId, userId), eq(clinicMemberships.status, "active")))
      .limit(1);

    const membership = memberships[0];
    if (!membership) {
      throw new ApiError(404, "not_found", "Clinic not found");
    }

    const granted = await hasPermission(tx, membership.roleKey, permissionKey);
    if (!granted) {
      throw new ApiError(403, "forbidden", "You do not have permission to perform this action");
    }

    return { roleKey: membership.roleKey, userId };
  });
}

/**
 * Convenience wrapper: assert `permissionKey`, then run `operation` inside the
 * clinic's RLS-scoped tenant transaction. Mirrors the `withSetupAccess` shape
 * earlier flows used, but gated by the permission catalog instead of a
 * hardcoded role check.
 */
export async function withPermission<T>(
  db: Db,
  userId: string,
  clinicId: string,
  permissionKey: string,
  operation: (tx: DbTransaction, ctx: ClinicPermission) => Promise<T>,
): Promise<T> {
  const ctx = await requirePermission(db, userId, clinicId, permissionKey);
  return runWithTenant(db, clinicId, (tx) => operation(tx, ctx));
}
