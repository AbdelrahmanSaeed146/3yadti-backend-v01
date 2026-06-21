import { and, eq, sql } from "drizzle-orm";

import { writeAuditLog } from "../audit/service.js";
import { hasPermission, requirePermission } from "../auth/permissions.js";
import { cancelAppointmentInTx, ownDoctorId, tenantTimezone } from "../bookings/service.js";
import type { Db } from "../db/client.js";
import { availabilityExceptions, availabilityRules, branches, closures, doctors, operatorRequests } from "../db/schema.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { getRequestContext } from "../http/middleware/request-context.js";
import { ApiError } from "../http/errors.js";

/**
 * Flow 6 · S4 — Schedule & closures (CAT-02). The heart is the TWO-CASE RULE:
 *
 *   • Dates with NO bookings → the change applies INSTANTLY and silently
 *     (Category A — "her free time is hers").
 *   • Dates WITH bookings → a doctor's save becomes an operator REQUEST
 *     (manager/owner cost + execute later, Flow 8); an owner/manager
 *     (`availability.manage_any`) EXECUTES straight away — the schedule change
 *     applies and every affected booking is cancelled with one patient-touch
 *     message each (the bulk cost popup), opted-out patients left for manual
 *     calls.
 *
 * Clinic closures (holidays) are owner/manager only and cancel affected bookings
 * across ALL doctors in the closed branch(es).
 *
 * RBAC (PERMISSIONS_SEED_CATALOG §8): `availability.manage_own_free` (owner +
 * doctor, own free dates), `availability.request` (doctor, booked dates →
 * request), `availability.manage_any` (owner + manager, any doctor + execute
 * over bookings). Reception has none → 403 on every mutation, view only.
 */

const PERM_VIEW = "appointment.view"; // membership gate — all four roles hold it (doctor own-scope layered on top)
const PERM_MANAGE_ANY = "availability.manage_any";
const PERM_MANAGE_OWN_FREE = "availability.manage_own_free";
const PERM_REQUEST = "availability.request";

// Booking rules are platform defaults (CONSTANTS / admin.html); per-clinic tuning
// is a Flow 8 settings concern. Returned read-only for the CAT-02 display.
const LEAD_TIME_MINUTES = 30;
const CANCEL_CUTOFF_MINUTES = 120;

// Future bookings a schedule change can strand. InConsultation/Seen are in/after
// the room — never auto-cancelled by a schedule edit.
const AFFECTED_STATES = sql`'Confirmed', 'Reminded', 'AwaitingConfirm', 'CheckedIn'`;
const MAX_AFFECTED = 500;

function currentRequestId() {
  return getRequestContext()?.requestId ?? "system";
}

export type WeeklyRuleDto = {
  id: string;
  branch_id: string;
  branch_name: string;
  day_of_week: number;
  start_time: string;
  end_time: string;
  slot_duration_minutes: number;
  status: string;
};

export type ExceptionDto = {
  id: string;
  doctor_id: string;
  branch_id: string;
  branch_name: string;
  exception_date: string;
  kind: "day_off" | "custom_hours";
  start_time: string | null;
  end_time: string | null;
  reason: string | null;
};

export type ClosureDto = {
  id: string;
  branch_id: string | null;
  branch_name: string | null;
  starts_on: string;
  ends_on: string;
  reason: string | null;
};

export type ScheduleDto = {
  doctor_id: string | null;
  weekly: WeeklyRuleDto[];
  exceptions: ExceptionDto[];
  closures: ClosureDto[];
  booking_rules: { lead_time_minutes: number; cancel_cutoff_minutes: number };
};

export type ScheduleChangeResult = {
  mode: "applied" | "requested" | "executed";
  affected: number;
  cancelled: number;
  messaged: number;
  manual: number;
  request_id?: string;
  exception_ids?: string[];
  closure_id?: string;
};

/* --------------------------------- read --------------------------------- */

export async function getSchedule(db: Db, userId: string, clinicId: string, doctorIdParam?: string | null): Promise<ScheduleDto> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_VIEW);

  return runWithTenant(db, clinicId, async (tx) => {
    const timezone = await tenantTimezone(tx, clinicId);

    // A doctor only ever sees her OWN schedule — the catalog "own" scope.
    let doctorId = doctorIdParam ?? null;
    if (roleKey === "doctor") {
      doctorId = await ownDoctorId(tx, clinicId, userId);
    } else if (!doctorId) {
      doctorId = await firstActiveDoctorId(tx);
    }

    const weekly = doctorId ? await loadWeeklyRules(tx, doctorId) : [];
    const exceptions = doctorId ? await loadUpcomingExceptions(tx, doctorId, timezone) : [];
    const clinicClosures = await loadUpcomingClosures(tx, timezone);

    return {
      doctor_id: doctorId,
      weekly,
      exceptions,
      closures: clinicClosures,
      booking_rules: { lead_time_minutes: LEAD_TIME_MINUTES, cancel_cutoff_minutes: CANCEL_CUTOFF_MINUTES },
    };
  });
}

/* ----------------------- weekly rule edit (Category A) ----------------------- */

export async function updateAvailabilityRule(
  db: Db,
  userId: string,
  clinicId: string,
  ruleId: string,
  patch: { startTime?: string | undefined; endTime?: string | undefined; slotDurationMinutes?: number | undefined; status?: string | undefined },
): Promise<{ rule: WeeklyRuleDto }> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_VIEW);

  const rule = await runWithTenant(db, clinicId, async (tx) => {
    const rows = await tx
      .select({ id: availabilityRules.id, doctorId: availabilityRules.doctorId })
      .from(availabilityRules)
      .where(eq(availabilityRules.id, ruleId))
      .limit(1);
    const target = rows[0];
    if (!target) {
      throw new ApiError(404, "not_found", "Schedule rule not found");
    }
    await assertCanManageDoctorSchedule(tx, clinicId, userId, roleKey, target.doctorId);

    // A weekly-template edit is Category A: existing confirmed bookings keep their
    // slots (never displaced) — the template only governs FUTURE bookability.
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.startTime !== undefined) updates.startTime = patch.startTime;
    if (patch.endTime !== undefined) updates.endTime = patch.endTime;
    if (patch.slotDurationMinutes !== undefined) updates.slotDurationMinutes = patch.slotDurationMinutes;
    if (patch.status !== undefined) {
      if (patch.status !== "active" && patch.status !== "inactive") {
        throw new ApiError(422, "validation_error", "Invalid status", [{ field: "status", reason: "invalid" }]);
      }
      updates.status = patch.status;
    }
    await tx.update(availabilityRules).set(updates).where(eq(availabilityRules.id, ruleId));

    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "schedule.rule_update",
      targetType: "availability_rule",
      targetId: ruleId,
      requestId: currentRequestId(),
      metadata: { category: "A_silent", doctorId: target.doctorId },
    });

    const updated = await loadWeeklyRule(tx, ruleId);
    if (!updated) {
      throw new ApiError(404, "not_found", "Schedule rule not found");
    }
    return updated;
  });

  return { rule };
}

/* ----------------- availability exceptions — the two-case rule ----------------- */

export type ExceptionInput = {
  branchId?: string | null;
  exceptionDate: string; // range start (single day when endDate is omitted)
  endDate?: string | null; // inclusive range end — a multi-day vacation (day_off only)
  kind: "day_off" | "custom_hours";
  startTime?: string | null;
  endTime?: string | null;
  slotDurationMinutes?: number | null;
  reason?: string | null;
  notify?: boolean | undefined;
};

const MAX_RANGE_DAYS = 92;

// Inclusive YYYY-MM-DD date list. A vacation can span weeks; one request/execute
// covers the whole range rather than N single-day operations.
function expandDates(start: string, end: string): string[] {
  const out: string[] = [];
  const startMs = new Date(`${start}T00:00:00Z`).getTime();
  const endMs = new Date(`${end}T00:00:00Z`).getTime();
  for (let ms = startMs; ms <= endMs && out.length < MAX_RANGE_DAYS; ms += 86_400_000) {
    out.push(new Date(ms).toISOString().slice(0, 10));
  }
  return out;
}

export async function createAvailabilityException(
  db: Db,
  userId: string,
  clinicId: string,
  doctorId: string,
  input: ExceptionInput,
): Promise<ScheduleChangeResult> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_VIEW);

  if (input.kind === "custom_hours" && (!input.startTime || !input.endTime)) {
    throw new ApiError(422, "validation_error", "custom_hours needs a start and end time", [{ field: "start_time", reason: "required" }]);
  }

  // custom_hours replaces ONE day's window; only day_off spans a range.
  const startDate = input.exceptionDate;
  const endDate = input.kind === "custom_hours" ? input.exceptionDate : input.endDate ?? input.exceptionDate;
  if (endDate < startDate) {
    throw new ApiError(422, "validation_error", "End date is before the start date", [{ field: "end_date", reason: "before_start" }]);
  }
  const dates = expandDates(startDate, endDate);

  return runWithTenant(db, clinicId, async (tx) => {
    const timezone = await tenantTimezone(tx, clinicId);
    await assertActiveDoctor(tx, doctorId);

    // Permission shape for THIS doctor's schedule.
    const canManageAny = await hasPermission(tx, roleKey, PERM_MANAGE_ANY);
    const isOwnDoctor = roleKey === "doctor" && (await ownDoctorId(tx, clinicId, userId)) === doctorId;
    const canManageOwnFree = await hasPermission(tx, roleKey, PERM_MANAGE_OWN_FREE);
    const canRequest = await hasPermission(tx, roleKey, PERM_REQUEST);
    if (!canManageAny && !(isOwnDoctor && (canManageOwnFree || canRequest))) {
      throw new ApiError(403, "forbidden", "You cannot change this doctor's schedule");
    }

    // Resolve the branch set: an explicit branch, else every branch the doctor
    // works at (a day off means off everywhere she sees patients).
    const branchIds = await resolveExceptionBranches(tx, doctorId, input.branchId ?? null);

    const affected = await affectedByException(tx, {
      doctorId,
      branchIds,
      timezone,
      startDate,
      endDate,
      kind: input.kind,
      startTime: input.startTime ?? null,
      endTime: input.endTime ?? null,
    });

    // CASE 1 — no bookings in range → instant & silent (Category A), any actor
    // with a schedule power.
    if (affected.length === 0) {
      const exceptionIds = await insertExceptions(tx, clinicId, doctorId, branchIds, dates, input, userId);
      await writeAuditLog(tx, {
        tenantId: clinicId,
        actorUserId: userId,
        action: "schedule.exception_create",
        targetType: "availability_exception",
        targetId: exceptionIds[0] ?? doctorId,
        requestId: currentRequestId(),
        metadata: { category: "A_silent", kind: input.kind, startDate, endDate, branchIds, affected: 0 },
      });
      return { mode: "applied", affected: 0, cancelled: 0, messaged: 0, manual: 0, exception_ids: exceptionIds };
    }

    // CASE 2 — bookings in range.
    if (!canManageAny) {
      // Doctor's path: her save becomes a REQUEST (booked dates spend the clinic's
      // money — the accountable people decide). The exception is NOT applied now;
      // owner/manager execute it from the Requests inbox (Flow 8).
      if (!canRequest) {
        throw new ApiError(403, "forbidden", "Changing a booked date needs a manager — raise a request");
      }
      const request = await tx
        .insert(operatorRequests)
        .values({
          tenantId: clinicId,
          type: "availability_change",
          status: "pending",
          requestedByUserId: userId,
          doctorId,
          targetKind: "availability_exception",
          payload: {
            kind: input.kind,
            startDate,
            endDate,
            dates,
            branchIds,
            startTime: input.startTime ?? null,
            endTime: input.endTime ?? null,
            slotDurationMinutes: input.slotDurationMinutes ?? null,
            reason: input.reason ?? null,
            affectedBookingIds: affected.map((a) => a.id),
          },
          costPreview: { affected: affected.length },
          lastPingedAt: new Date(),
        })
        .returning({ id: operatorRequests.id });
      const requestId = request[0]!.id;
      await writeAuditLog(tx, {
        tenantId: clinicId,
        actorUserId: userId,
        action: "request.create",
        targetType: "operator_request",
        targetId: requestId,
        requestId: currentRequestId(),
        metadata: { category: "A_silent", type: "availability_change", doctorId, affected: affected.length },
      });
      return { mode: "requested", affected: affected.length, cancelled: 0, messaged: 0, manual: 0, request_id: requestId };
    }

    // Owner/manager path: EXECUTE over bookings now — apply the exception + cancel
    // each affected booking (the bulk cost popup). `notify` defaults true; an
    // opted-out patient is left for a manual call (no auto-message).
    const exceptionIds = await insertExceptions(tx, clinicId, doctorId, branchIds, dates, input, userId);
    const batchNotify = input.notify ?? true;
    const summary = await cancelAffected(tx, clinicId, userId, affected, batchNotify, "doctor_day_off", "schedule.exception_execute");
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "schedule.exception_execute",
      targetType: "availability_exception",
      targetId: exceptionIds[0] ?? doctorId,
      requestId: currentRequestId(),
      metadata: {
        category: "B_patient_touch",
        bulk: true,
        kind: input.kind,
        startDate,
        endDate,
        branchIds,
        costPreview: { affected: affected.length, messaged: summary.messaged, manual: summary.manual },
      },
    });
    return { mode: "executed", affected: affected.length, exception_ids: exceptionIds, ...summary };
  });
}

export async function deleteAvailabilityException(db: Db, userId: string, clinicId: string, exceptionId: string): Promise<{ deleted: true }> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_VIEW);

  await runWithTenant(db, clinicId, async (tx) => {
    const rows = await tx
      .select({ id: availabilityExceptions.id, doctorId: availabilityExceptions.doctorId })
      .from(availabilityExceptions)
      .where(eq(availabilityExceptions.id, exceptionId))
      .limit(1);
    const target = rows[0];
    if (!target) {
      throw new ApiError(404, "not_found", "Schedule exception not found");
    }
    await assertCanManageDoctorSchedule(tx, clinicId, userId, roleKey, target.doctorId);
    // Removing an exception only RE-OPENS the date for booking — no patient-touch.
    await tx.delete(availabilityExceptions).where(eq(availabilityExceptions.id, exceptionId));
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "schedule.exception_delete",
      targetType: "availability_exception",
      targetId: exceptionId,
      requestId: currentRequestId(),
      metadata: { category: "A_silent", doctorId: target.doctorId },
    });
  });

  return { deleted: true };
}

/* ----------------------------- closures (O/M) ----------------------------- */

export type ClosureInput = { branchId?: string | null; startsOn: string; endsOn: string; reason?: string | null; notify?: boolean | undefined };

export async function createClosure(db: Db, userId: string, clinicId: string, input: ClosureInput): Promise<ScheduleChangeResult> {
  // Closures are owner/manager only — there is no doctor "request" path here.
  await requirePermission(db, userId, clinicId, PERM_MANAGE_ANY);

  if (input.endsOn < input.startsOn) {
    throw new ApiError(422, "validation_error", "End date is before the start date", [{ field: "ends_on", reason: "before_start" }]);
  }

  return runWithTenant(db, clinicId, async (tx) => {
    const timezone = await tenantTimezone(tx, clinicId);
    const branchId = input.branchId ?? null;
    if (branchId) {
      await assertBranchInTenant(tx, branchId);
    }

    const affected = await affectedByClosure(tx, { timezone, branchId, startsOn: input.startsOn, endsOn: input.endsOn });

    const inserted = await tx
      .insert(closures)
      .values({ tenantId: clinicId, branchId, startsOn: input.startsOn, endsOn: input.endsOn, reason: input.reason ?? null, createdByUserId: userId })
      .returning({ id: closures.id });
    const closureId = inserted[0]!.id;

    if (affected.length === 0) {
      await writeAuditLog(tx, {
        tenantId: clinicId,
        actorUserId: userId,
        action: "schedule.closure_create",
        targetType: "closure",
        targetId: closureId,
        requestId: currentRequestId(),
        metadata: { category: "A_silent", branchId, startsOn: input.startsOn, endsOn: input.endsOn, affected: 0 },
      });
      return { mode: "applied", affected: 0, cancelled: 0, messaged: 0, manual: 0, closure_id: closureId };
    }

    const batchNotify = input.notify ?? true;
    const summary = await cancelAffected(tx, clinicId, userId, affected, batchNotify, "clinic_closure", "schedule.closure_execute");
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "schedule.closure_execute",
      targetType: "closure",
      targetId: closureId,
      requestId: currentRequestId(),
      metadata: {
        category: "B_patient_touch",
        bulk: true,
        branchId,
        startsOn: input.startsOn,
        endsOn: input.endsOn,
        costPreview: { affected: affected.length, messaged: summary.messaged, manual: summary.manual },
      },
    });
    return { mode: "executed", affected: affected.length, closure_id: closureId, ...summary };
  });
}

export async function deleteClosure(db: Db, userId: string, clinicId: string, closureId: string): Promise<{ deleted: true }> {
  await requirePermission(db, userId, clinicId, PERM_MANAGE_ANY);

  await runWithTenant(db, clinicId, async (tx) => {
    const deleted = await tx.delete(closures).where(eq(closures.id, closureId)).returning({ id: closures.id });
    if (deleted.length === 0) {
      throw new ApiError(404, "not_found", "Closure not found");
    }
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "schedule.closure_delete",
      targetType: "closure",
      targetId: closureId,
      requestId: currentRequestId(),
      metadata: { category: "A_silent" },
    });
  });

  return { deleted: true };
}

/* ------------------------- request execution (Flow 8) ------------------------- */

// Shape of an `availability_change` request's `payload` (written by the doctor's
// booked-date save above). The Requests inbox (Flow 8 / TM-02) replays it.
export type AvailabilityChangeRequestPayload = {
  kind: "day_off" | "custom_hours";
  startDate: string;
  endDate: string;
  dates: string[];
  branchIds: string[];
  startTime: string | null;
  endTime: string | null;
  slotDurationMinutes: number | null;
  reason: string | null;
};

/**
 * Execute a doctor-raised `availability_change` request, owner/manager side
 * (TM-02). Runs inside the caller's already-permission-checked tenant tx. It is
 * the SAME machinery as the owner/manager inline execute path: insert the
 * exception(s) + cancel each affected booking with one patient-touch message
 * (opted-out patients left for a manual call). Affected bookings are
 * RE-RESOLVED live — between raising and executing, bookings may have been
 * cancelled or added, so the cost reflects current reality, not the stale
 * snapshot in the payload.
 */
export async function executeAvailabilityChangeRequestInTx(
  tx: DbTransaction,
  clinicId: string,
  executorUserId: string,
  doctorId: string,
  payload: AvailabilityChangeRequestPayload,
  notify: boolean,
): Promise<{ affected: number; cancelled: number; messaged: number; manual: number; exception_ids: string[] }> {
  const timezone = await tenantTimezone(tx, clinicId);
  const affected = await affectedByException(tx, {
    doctorId,
    branchIds: payload.branchIds,
    timezone,
    startDate: payload.startDate,
    endDate: payload.endDate,
    kind: payload.kind,
    startTime: payload.startTime,
    endTime: payload.endTime,
  });
  const exceptionInput: ExceptionInput = {
    exceptionDate: payload.startDate,
    endDate: payload.endDate,
    kind: payload.kind,
    startTime: payload.startTime,
    endTime: payload.endTime,
    slotDurationMinutes: payload.slotDurationMinutes,
    reason: payload.reason,
  };
  const exceptionIds = await insertExceptions(tx, clinicId, doctorId, payload.branchIds, payload.dates, exceptionInput, executorUserId);
  const summary = await cancelAffected(tx, clinicId, executorUserId, affected, notify, "doctor_day_off", "schedule.exception_execute");
  return { affected: affected.length, exception_ids: exceptionIds, ...summary };
}

/* --------------------------------- helpers --------------------------------- */

type AffectedBooking = { id: string; remindersEnabled: boolean };

async function cancelAffected(
  tx: DbTransaction,
  clinicId: string,
  userId: string,
  affected: AffectedBooking[],
  batchNotify: boolean,
  reason: string,
  auditAction: string,
): Promise<{ cancelled: number; messaged: number; manual: number }> {
  let cancelled = 0;
  let messaged = 0;
  let manual = 0;
  for (const booking of affected) {
    // Opted-out patients are never auto-messaged (left for a manual call).
    const notify = batchNotify && booking.remindersEnabled;
    const result = await cancelAppointmentInTx(tx, clinicId, userId, booking.id, { notify, reason, auditAction });
    if (result.cancelled) {
      cancelled += 1;
      if (result.touch?.messaged) messaged += 1;
      else manual += 1;
    }
  }
  return { cancelled, messaged, manual };
}

async function affectedByException(
  tx: DbTransaction,
  input: { doctorId: string; branchIds: string[]; timezone: string; startDate: string; endDate: string; kind: "day_off" | "custom_hours"; startTime: string | null; endTime: string | null },
): Promise<AffectedBooking[]> {
  if (input.branchIds.length === 0) {
    return [];
  }
  // custom_hours strands only the bookings that fall OUTSIDE the new window.
  const windowFilter =
    input.kind === "custom_hours" && input.startTime && input.endTime
      ? sql`AND ((a.starts_at AT TIME ZONE ${input.timezone})::time < ${input.startTime}::time OR (a.ends_at AT TIME ZONE ${input.timezone})::time > ${input.endTime}::time)`
      : sql``;
  const branchList = sql.join(
    input.branchIds.map((b) => sql`${b}::uuid`),
    sql`, `,
  );
  const result = await tx.execute(sql`
    SELECT a.id, COALESCE(pcp.reminders_enabled, true) AS reminders_enabled
    FROM appointments a
    LEFT JOIN patient_clinic_profiles pcp ON pcp.patient_id = a.patient_id AND pcp.tenant_id = a.tenant_id
    WHERE a.doctor_id = ${input.doctorId}::uuid
      AND a.branch_id IN (${branchList})
      AND a.state IN (${AFFECTED_STATES})
      AND (a.starts_at AT TIME ZONE ${input.timezone})::date BETWEEN ${input.startDate}::date AND ${input.endDate}::date
      ${windowFilter}
    ORDER BY a.starts_at ASC
    LIMIT ${MAX_AFFECTED}
  `);
  return rowsToAffected(result);
}

async function affectedByClosure(
  tx: DbTransaction,
  input: { timezone: string; branchId: string | null; startsOn: string; endsOn: string },
): Promise<AffectedBooking[]> {
  const branchFilter = input.branchId ? sql`AND a.branch_id = ${input.branchId}::uuid` : sql``;
  const result = await tx.execute(sql`
    SELECT a.id, COALESCE(pcp.reminders_enabled, true) AS reminders_enabled
    FROM appointments a
    LEFT JOIN patient_clinic_profiles pcp ON pcp.patient_id = a.patient_id AND pcp.tenant_id = a.tenant_id
    WHERE a.state IN (${AFFECTED_STATES})
      ${branchFilter}
      AND (a.starts_at AT TIME ZONE ${input.timezone})::date BETWEEN ${input.startsOn}::date AND ${input.endsOn}::date
    ORDER BY a.starts_at ASC
    LIMIT ${MAX_AFFECTED}
  `);
  return rowsToAffected(result);
}

function rowsToAffected(result: unknown): AffectedBooking[] {
  const rows = (result as unknown as { rows?: Array<{ id: string; reminders_enabled: boolean }> }).rows ?? [];
  return rows.map((row) => ({ id: row.id, remindersEnabled: row.reminders_enabled }));
}

async function insertExceptions(
  tx: DbTransaction,
  clinicId: string,
  doctorId: string,
  branchIds: string[],
  dates: string[],
  input: ExceptionInput,
  userId: string,
): Promise<string[]> {
  const values = dates.flatMap((exceptionDate) =>
    branchIds.map((branchId) => ({
      tenantId: clinicId,
      doctorId,
      branchId,
      exceptionDate,
      kind: input.kind,
      startTime: input.kind === "custom_hours" ? input.startTime ?? null : null,
      endTime: input.kind === "custom_hours" ? input.endTime ?? null : null,
      slotDurationMinutes: input.slotDurationMinutes ?? null,
      reason: input.reason ?? null,
      createdByUserId: userId,
    })),
  );
  const inserted = await tx.insert(availabilityExceptions).values(values).returning({ id: availabilityExceptions.id });
  return inserted.map((row) => row.id);
}

async function resolveExceptionBranches(tx: DbTransaction, doctorId: string, branchId: string | null): Promise<string[]> {
  if (branchId) {
    await assertBranchInTenant(tx, branchId);
    return [branchId];
  }
  // Every branch the doctor has working hours at; fall back to the primary branch.
  const ruleBranches = await tx
    .selectDistinct({ branchId: availabilityRules.branchId })
    .from(availabilityRules)
    .where(eq(availabilityRules.doctorId, doctorId));
  if (ruleBranches.length > 0) {
    return ruleBranches.map((row) => row.branchId);
  }
  const primary = await tx.select({ id: branches.id }).from(branches).where(eq(branches.status, "active")).orderBy(sql`is_primary DESC`).limit(1);
  if (!primary[0]) {
    throw new ApiError(422, "validation_error", "No branch to apply the schedule change to", [{ field: "branch_id", reason: "required" }]);
  }
  return [primary[0].id];
}

async function assertCanManageDoctorSchedule(tx: DbTransaction, clinicId: string, userId: string, roleKey: string, doctorId: string): Promise<void> {
  if (await hasPermission(tx, roleKey, PERM_MANAGE_ANY)) {
    return;
  }
  const isOwnDoctor = roleKey === "doctor" && (await ownDoctorId(tx, clinicId, userId)) === doctorId;
  if (isOwnDoctor && (await hasPermission(tx, roleKey, PERM_MANAGE_OWN_FREE))) {
    return;
  }
  throw new ApiError(403, "forbidden", "You cannot change this doctor's schedule");
}

async function assertActiveDoctor(tx: DbTransaction, doctorId: string): Promise<void> {
  const rows = await tx.select({ id: doctors.id, status: doctors.status }).from(doctors).where(eq(doctors.id, doctorId)).limit(1);
  if (!rows[0] || rows[0].status !== "active") {
    throw new ApiError(404, "not_found", "Doctor not found");
  }
}

async function assertBranchInTenant(tx: DbTransaction, branchId: string): Promise<void> {
  const rows = await tx.select({ id: branches.id }).from(branches).where(and(eq(branches.id, branchId), eq(branches.status, "active"))).limit(1);
  if (!rows[0]) {
    throw new ApiError(404, "not_found", "Branch not found");
  }
}

async function firstActiveDoctorId(tx: DbTransaction): Promise<string | null> {
  const rows = await tx.select({ id: doctors.id }).from(doctors).where(eq(doctors.status, "active")).orderBy(doctors.createdAt).limit(1);
  return rows[0]?.id ?? null;
}

async function loadWeeklyRules(tx: DbTransaction, doctorId: string): Promise<WeeklyRuleDto[]> {
  const result = await tx.execute(sql`
    SELECT r.id, r.branch_id, b.name AS branch_name, r.day_of_week, r.start_time, r.end_time, r.slot_duration_minutes, r.status
    FROM availability_rules r
    JOIN branches b ON b.id = r.branch_id
    WHERE r.doctor_id = ${doctorId}::uuid
    ORDER BY r.day_of_week ASC, r.start_time ASC
  `);
  const rows = (result as unknown as { rows?: WeeklyRuleRow[] }).rows ?? [];
  return rows.map(mapWeeklyRow);
}

async function loadWeeklyRule(tx: DbTransaction, ruleId: string): Promise<WeeklyRuleDto | null> {
  const result = await tx.execute(sql`
    SELECT r.id, r.branch_id, b.name AS branch_name, r.day_of_week, r.start_time, r.end_time, r.slot_duration_minutes, r.status
    FROM availability_rules r
    JOIN branches b ON b.id = r.branch_id
    WHERE r.id = ${ruleId}::uuid
    LIMIT 1
  `);
  const row = (result as unknown as { rows?: WeeklyRuleRow[] }).rows?.[0];
  return row ? mapWeeklyRow(row) : null;
}

type WeeklyRuleRow = {
  id: string;
  branch_id: string;
  branch_name: string;
  day_of_week: number;
  start_time: string;
  end_time: string;
  slot_duration_minutes: number;
  status: string;
};

function mapWeeklyRow(row: WeeklyRuleRow): WeeklyRuleDto {
  return {
    id: row.id,
    branch_id: row.branch_id,
    branch_name: row.branch_name,
    day_of_week: Number(row.day_of_week),
    start_time: String(row.start_time).slice(0, 5),
    end_time: String(row.end_time).slice(0, 5),
    slot_duration_minutes: Number(row.slot_duration_minutes),
    status: row.status,
  };
}

async function loadUpcomingExceptions(tx: DbTransaction, doctorId: string, timezone: string): Promise<ExceptionDto[]> {
  const result = await tx.execute(sql`
    SELECT e.id, e.doctor_id, e.branch_id, b.name AS branch_name, e.exception_date, e.kind, e.start_time, e.end_time, e.reason
    FROM availability_exceptions e
    JOIN branches b ON b.id = e.branch_id
    WHERE e.doctor_id = ${doctorId}::uuid
      AND e.exception_date >= (now() AT TIME ZONE ${timezone})::date
    ORDER BY e.exception_date ASC
    LIMIT 100
  `);
  const rows = (result as unknown as { rows?: ExceptionRow[] }).rows ?? [];
  return rows.map((row) => ({
    id: row.id,
    doctor_id: row.doctor_id,
    branch_id: row.branch_id,
    branch_name: row.branch_name,
    exception_date: String(row.exception_date).slice(0, 10),
    kind: row.kind as "day_off" | "custom_hours",
    start_time: row.start_time ? String(row.start_time).slice(0, 5) : null,
    end_time: row.end_time ? String(row.end_time).slice(0, 5) : null,
    reason: row.reason,
  }));
}

type ExceptionRow = {
  id: string;
  doctor_id: string;
  branch_id: string;
  branch_name: string;
  exception_date: string;
  kind: string;
  start_time: string | null;
  end_time: string | null;
  reason: string | null;
};

async function loadUpcomingClosures(tx: DbTransaction, timezone: string): Promise<ClosureDto[]> {
  const result = await tx.execute(sql`
    SELECT c.id, c.branch_id, b.name AS branch_name, c.starts_on, c.ends_on, c.reason
    FROM closures c
    LEFT JOIN branches b ON b.id = c.branch_id
    WHERE c.ends_on >= (now() AT TIME ZONE ${timezone})::date
    ORDER BY c.starts_on ASC
    LIMIT 100
  `);
  const rows = (result as unknown as { rows?: ClosureRow[] }).rows ?? [];
  return rows.map((row) => ({
    id: row.id,
    branch_id: row.branch_id,
    branch_name: row.branch_name,
    starts_on: String(row.starts_on).slice(0, 10),
    ends_on: String(row.ends_on).slice(0, 10),
    reason: row.reason,
  }));
}

type ClosureRow = { id: string; branch_id: string | null; branch_name: string | null; starts_on: string; ends_on: string; reason: string | null };
