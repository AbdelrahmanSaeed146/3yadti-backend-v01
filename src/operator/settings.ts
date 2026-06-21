import { eq } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { tenants } from "../db/schema.js";
import type { DbTransaction } from "../db/tenant.js";
import { withPermission } from "../auth/permissions.js";
import { writeAuditLog } from "../audit/service.js";
import { getRequestContext } from "../http/middleware/request-context.js";
import { ApiError } from "../http/errors.js";

/* ============================================================
   Clinic settings (SET-01). The owner/manager-tunable, clinic-wide
   settings hub: profile (name + contact), the public announcement
   strip, the booking rules (lead time + cancel/reschedule cutoffs,
   enforced live in the booking funnel + the patient manage link),
   and the post-visit follow-up nudge toggle.

   Gate: clinic.settings.manage → owner + manager. Reception/doctor
   hold neither → no Settings tab (404/403).
   ============================================================ */

const PERM_MANAGE = "clinic.settings.manage";

// Sane operator-facing bounds (the platform hard floor/ceiling).
const LEAD_MAX = 720; // 12 h
const CUTOFF_MAX = 1440; // 24 h
const ANNOUNCEMENT_MAX = 280;

function currentRequestId(): string {
  return getRequestContext()?.requestId ?? "system";
}

export interface ClinicSettings {
  displayName: string;
  contactPhoneE164: string | null;
  announcement: string | null;
  leadTimeMinutes: number;
  cancelCutoffMinutes: number;
  rescheduleCutoffMinutes: number;
  followupNudgeEnabled: boolean;
  packageKey: string;
}

export interface UpdateSettingsInput {
  displayName?: string | undefined;
  contactPhoneE164?: string | null | undefined;
  announcement?: string | null | undefined;
  leadTimeMinutes?: number | undefined;
  cancelCutoffMinutes?: number | undefined;
  rescheduleCutoffMinutes?: number | undefined;
  followupNudgeEnabled?: boolean | undefined;
}

export async function getSettings(db: Db, userId: string, clinicId: string): Promise<ClinicSettings> {
  return withPermission(db, userId, clinicId, PERM_MANAGE, async (tx) => {
    return loadSettings(tx, clinicId);
  });
}

export async function updateSettings(db: Db, userId: string, clinicId: string, input: UpdateSettingsInput): Promise<ClinicSettings> {
  return withPermission(db, userId, clinicId, PERM_MANAGE, async (tx, ctx) => {
    const before = await loadSettings(tx, clinicId);

    const set: Record<string, unknown> = { updatedAt: new Date() };
    if (input.displayName !== undefined) {
      const name = input.displayName.trim();
      if (name.length < 2) {
        throw new ApiError(422, "validation_error", "Clinic name is too short.", [{ field: "display_name", reason: "too_short" }]);
      }
      set.displayName = name;
    }
    if (input.contactPhoneE164 !== undefined) set.contactPhoneE164 = input.contactPhoneE164;
    if (input.announcement !== undefined) {
      const text = input.announcement?.trim() ?? null;
      if (text && text.length > ANNOUNCEMENT_MAX) {
        throw new ApiError(422, "validation_error", "The announcement is too long.", [{ field: "announcement", reason: "too_long" }]);
      }
      set.announcement = text && text.length > 0 ? text : null;
    }
    if (input.leadTimeMinutes !== undefined) set.leadTimeMinutes = assertRange(input.leadTimeMinutes, 0, LEAD_MAX, "lead_time_minutes");
    if (input.cancelCutoffMinutes !== undefined) set.cancelCutoffMinutes = assertRange(input.cancelCutoffMinutes, 0, CUTOFF_MAX, "cancel_cutoff_minutes");
    if (input.rescheduleCutoffMinutes !== undefined) set.rescheduleCutoffMinutes = assertRange(input.rescheduleCutoffMinutes, 0, CUTOFF_MAX, "reschedule_cutoff_minutes");
    if (input.followupNudgeEnabled !== undefined) set.followupNudgeEnabled = input.followupNudgeEnabled;

    await tx.update(tenants).set(set).where(eq(tenants.id, clinicId));
    const after = await loadSettings(tx, clinicId);

    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: ctx.userId,
      action: "clinic.settings.update",
      targetType: "tenant",
      targetId: clinicId,
      requestId: currentRequestId(),
      metadata: { changed: Object.keys(set).filter((k) => k !== "updatedAt"), before, after },
    });

    return after;
  });
}

// ---- internals -------------------------------------------------------------

async function loadSettings(tx: DbTransaction, clinicId: string): Promise<ClinicSettings> {
  const rows = await tx
    .select({
      displayName: tenants.displayName,
      contactPhoneE164: tenants.contactPhoneE164,
      announcement: tenants.announcement,
      leadTimeMinutes: tenants.leadTimeMinutes,
      cancelCutoffMinutes: tenants.cancelCutoffMinutes,
      rescheduleCutoffMinutes: tenants.rescheduleCutoffMinutes,
      followupNudgeEnabled: tenants.followupNudgeEnabled,
      packageKey: tenants.packageKey,
    })
    .from(tenants)
    .where(eq(tenants.id, clinicId))
    .limit(1);
  const t = rows[0];
  if (!t) {
    throw new ApiError(404, "not_found", "Clinic not found");
  }
  return {
    displayName: t.displayName,
    contactPhoneE164: t.contactPhoneE164 ?? null,
    announcement: t.announcement ?? null,
    leadTimeMinutes: t.leadTimeMinutes,
    cancelCutoffMinutes: t.cancelCutoffMinutes,
    rescheduleCutoffMinutes: t.rescheduleCutoffMinutes,
    followupNudgeEnabled: t.followupNudgeEnabled,
    packageKey: t.packageKey,
  };
}

function assertRange(value: number, min: number, max: number, field: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ApiError(422, "validation_error", `${field} must be between ${min} and ${max} minutes.`, [{ field, reason: "out_of_range" }]);
  }
  return value;
}
