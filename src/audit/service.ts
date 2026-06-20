import { auditLogs } from "../db/schema.js";
import type { DbTransaction } from "../db/tenant.js";

/**
 * Audit-log writer (Flow 5+). The `audit_logs` table has existed since Flow 0
 * but nothing wrote to it; Flow 5 is the first flow whose product rules require
 * a durable trail (walk-in skip-OTP, force-close, and other privileged or
 * patient-touch operator actions).
 *
 * Runs inside the caller's transaction so the audit row commits atomically with
 * the action it records — never a half-applied change with no trail (or a trail
 * with no change). Must run inside a `runWithTenant` transaction: the RLS
 * policy allows `tenant_id IS NULL OR tenant_id = app.tenant_id`, so for
 * tenant-scoped actions pass `tenantId` equal to the active clinic.
 */

export interface AuditLogInput {
  /** Stable verb identifying the action, e.g. "session.force_close". */
  action: string;
  /** The kind of entity acted on, e.g. "session_doctor", "appointment". */
  targetType: string;
  /** Correlates the row with the originating request (X-Request-Id). */
  requestId: string;
  /** Clinic the action belongs to; null only for platform-scoped events. */
  tenantId?: string | null;
  /** The acting user, when known. */
  actorUserId?: string | null;
  /** The acted-on entity id, when applicable. */
  targetId?: string | null;
  /** Structured context (counts, before/after, decision flags). */
  metadata?: Record<string, unknown>;
}

export async function writeAuditLog(tx: DbTransaction, input: AuditLogInput): Promise<void> {
  await tx.insert(auditLogs).values({
    action: input.action,
    targetType: input.targetType,
    requestId: input.requestId,
    tenantId: input.tenantId ?? null,
    actorUserId: input.actorUserId ?? null,
    targetId: input.targetId ?? null,
    metadata: input.metadata ?? {},
  });
}
