import { and, eq, inArray, sql } from "drizzle-orm";

import { transitionAppointment } from "../appointments/state.js";
import { writeAuditLog } from "../audit/service.js";
import { requirePermission } from "../auth/permissions.js";
import { resolveEntitlements } from "../billing/entitlements.js";
import type { Db } from "../db/client.js";
import { branches, clinicSessions, doctors, queueEntries, queueEvents, sessionDoctors, tenants } from "../db/schema.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { getRequestContext } from "../http/middleware/request-context.js";
import { ApiError } from "../http/errors.js";
import { queues } from "../jobs/queues.js";
import { enqueue } from "../jobs/scheduler.js";
import { recordPatientMessage } from "../notifications/service.js";

/**
 * Flow 5 · S1 — operator Today board and session lifecycle (Start Clinic, Close,
 * Force-close). RBAC is the seeded permission catalog (requirePermission);
 * doctor-scoped powers add an ownership check on top. The appointment state
 * machine stays canonical — force-close cancels remaining bookings through
 * `transitionAppointment` and writes one notification-ledger row per affected
 * patient, plus a bulk audit row.
 *
 * Queue mechanics (call-next, mark-seen, the live board, idle auto-close) are
 * S2; this slice only sets up sessions and reads aggregate day stats.
 */

const PERM_VIEW = "appointment.view";
const PERM_START_CLOSE = "session.start_close";
const PERM_FORCE_CLOSE = "session.force_close";

const SESSION_HARD_CAP_HOURS = 12; // session_hard_cap_h (CONSTANTS_AND_ENUMS §13)
const ACTIVE_QUEUE_LANES = ["waiting", "called", "in_consultation"];
// fromStates guard for the force-close bulk cancel (kept in sync with the
// inlined SQL literal in forceCloseSession). Other day-stat state lists are
// inlined as SQL literals (constants, no user input — mirrors arrival.ts).
const FORCE_CLOSE_CANCEL_STATES = ["Confirmed", "Reminded", "CheckedIn"];

type SessionDoctorRow = typeof sessionDoctors.$inferSelect;

function currentRequestId() {
  return getRequestContext()?.requestId ?? "system";
}

// ---------------------------------------------------------------- reads

export async function getTodayBoard(db: Db, userId: string, clinicId: string) {
  await requirePermission(db, userId, clinicId, PERM_VIEW);

  return runWithTenant(db, clinicId, async (tx) => {
    const meta = await tenantMeta(tx, clinicId);
    const businessDate = await currentBusinessDate(tx, meta.timezone);

    const statsResult = await tx.execute(sql`
      SELECT
        count(*) FILTER (WHERE a.state NOT IN ('CancelledByPatient', 'CancelledByClinic', 'Rescheduled'))::int AS bookings,
        count(*) FILTER (WHERE a.state IN ('CheckedIn', 'InConsultation'))::int AS checked_in,
        count(*) FILTER (WHERE a.state = 'Seen')::int AS seen,
        count(*) FILTER (WHERE a.state = 'NoShow')::int AS no_show
      FROM appointments a
      WHERE a.tenant_id = ${clinicId}::uuid
        AND (a.starts_at AT TIME ZONE ${meta.timezone})::date = ${businessDate}::date
    `);
    const stats = (statsResult as unknown as { rows: Array<{ bookings: number; checked_in: number; seen: number; no_show: number }> }).rows[0] ?? {
      bookings: 0,
      checked_in: 0,
      seen: 0,
      no_show: 0,
    };

    const waitlistResult = await tx.execute(sql`
      SELECT count(*)::int AS waitlist
      FROM waitlist_entries
      WHERE tenant_id = ${clinicId}::uuid AND status = 'active' AND preferred_date = ${businessDate}::date
    `);
    const waitlist = (waitlistResult as unknown as { rows: Array<{ waitlist: number }> }).rows[0]?.waitlist ?? 0;

    const perDoctorResult = await tx.execute(sql`
      SELECT
        d.id AS doctor_id,
        d.display_name,
        d.specialty,
        count(a.id) FILTER (WHERE a.state NOT IN ('CancelledByPatient', 'CancelledByClinic', 'Rescheduled'))::int AS total,
        count(a.id) FILTER (WHERE a.state = 'Seen')::int AS seen,
        count(a.id) FILTER (WHERE a.state IN ('Confirmed', 'Reminded', 'CheckedIn', 'InConsultation'))::int AS waiting,
        count(a.id) FILTER (WHERE a.state = 'NoShow')::int AS no_show
      FROM doctors d
      LEFT JOIN appointments a
        ON a.doctor_id = d.id
        AND (a.starts_at AT TIME ZONE ${meta.timezone})::date = ${businessDate}::date
      WHERE d.tenant_id = ${clinicId}::uuid AND d.status = 'active'
      GROUP BY d.id, d.display_name, d.specialty
      ORDER BY d.display_name ASC
    `);
    const perDoctor = (perDoctorResult as unknown as {
      rows: Array<{ doctor_id: string; display_name: string; specialty: string; total: number; seen: number; waiting: number; no_show: number }>;
    }).rows;

    const sessions = await todaySessionRows(tx, clinicId, businessDate);
    const byDoctor = new Map(sessions.map((s) => [s.doctorId, s]));

    const doctorsBoard = perDoctor.map((row) => {
      const session = byDoctor.get(row.doctor_id);
      const status = session ? (session.status === "open" ? "in_session" : "closed") : "not_started";
      return {
        doctorId: row.doctor_id,
        name: row.display_name,
        specialty: row.specialty,
        status,
        sessionDoctorId: session?.id ?? null,
        startedAt: session?.startedAt ?? null,
        total: row.total,
        seen: row.seen,
        waiting: row.waiting,
        noShow: row.no_show,
      };
    });

    return {
      businessDate,
      timezone: meta.timezone,
      stats: {
        bookings: stats.bookings,
        checkedIn: stats.checked_in,
        seen: stats.seen,
        noShow: stats.no_show,
        waitlist,
      },
      doctors: doctorsBoard,
    };
  });
}

export async function getCurrentSessions(db: Db, userId: string, clinicId: string) {
  await requirePermission(db, userId, clinicId, PERM_VIEW);

  return runWithTenant(db, clinicId, async (tx) => {
    const meta = await tenantMeta(tx, clinicId);
    const businessDate = await currentBusinessDate(tx, meta.timezone);
    const sessions = await todaySessionRows(tx, clinicId, businessDate);
    return { businessDate, sessions };
  });
}

// ---------------------------------------------------------------- lifecycle

export async function startSession(db: Db, userId: string, clinicId: string, input: { doctorId: string; branchId: string }) {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_START_CLOSE);

  const result = await runWithTenant(db, clinicId, async (tx) => {
    const meta = await tenantMeta(tx, clinicId);
    const doctor = await loadDoctorRow(tx, input.doctorId, { requireActive: true });
    assertDoctorOwnership(roleKey, userId, doctor);
    await assertActiveBranch(tx, input.branchId);

    const businessDate = await currentBusinessDate(tx, meta.timezone);
    const clinicSession = await findOrCreateClinicSession(tx, clinicId, input.branchId, businessDate);

    const existingRows = await tx
      .select()
      .from(sessionDoctors)
      .where(and(eq(sessionDoctors.sessionId, clinicSession.id), eq(sessionDoctors.doctorId, input.doctorId)))
      .limit(1);
    const existing = existingRows[0];
    if (existing) {
      // Idempotent re-start of a live session; a closed one cannot silently reopen.
      if (existing.status === "open") {
        return { sessionDoctor: existing, started: false };
      }
      throw new ApiError(409, "conflict", "This doctor's clinic session has already been closed today.");
    }

    const insertedRows = await tx
      .insert(sessionDoctors)
      .values({ tenantId: clinicId, sessionId: clinicSession.id, doctorId: input.doctorId, status: "open", startedByUserId: userId })
      .returning();
    const sessionDoctor = insertedRows[0]!;

    await tx.insert(queueEvents).values({
      tenantId: clinicId,
      sessionDoctorId: sessionDoctor.id,
      eventType: "started",
      actorUserId: userId,
      metadata: { doctorId: input.doctorId, branchId: input.branchId },
    });
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "session.start",
      targetType: "session_doctor",
      targetId: sessionDoctor.id,
      requestId: currentRequestId(),
      metadata: { doctorId: input.doctorId, branchId: input.branchId, sessionId: clinicSession.id },
    });

    return { sessionDoctor, started: true };
  });

  if (result.started) {
    // 12h hard-cap safety close (per-session delayed job; mirrors holds.release-expired).
    await enqueue(
      queues.sessionsAutoClose,
      { tenantId: clinicId, sessionDoctorId: result.sessionDoctor.id },
      { startAfterSeconds: SESSION_HARD_CAP_HOURS * 3600 },
    );
  }

  return sessionDoctorResponse(result.sessionDoctor);
}

export async function closeSession(db: Db, userId: string, clinicId: string, sessionDoctorId: string) {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_START_CLOSE);

  return runWithTenant(db, clinicId, async (tx) => {
    const sessionDoctor = await loadSessionDoctor(tx, sessionDoctorId);
    const doctor = await loadDoctorRow(tx, sessionDoctor.doctorId, { requireActive: false });
    assertDoctorOwnership(roleKey, userId, doctor);

    if (sessionDoctor.status === "closed") {
      return sessionDoctorResponse(sessionDoctor);
    }

    // A clean close is only for an empty queue; patients still waiting need force-close.
    const active = await tx
      .select({ id: queueEntries.id })
      .from(queueEntries)
      .where(and(eq(queueEntries.sessionDoctorId, sessionDoctor.id), inArray(queueEntries.lane, ACTIVE_QUEUE_LANES)))
      .limit(1);
    if (active.length > 0) {
      throw new ApiError(409, "conflict", "Patients are still in the queue — use force-close to end the session early.", [
        { field: "queue", reason: "not_empty" },
      ]);
    }

    const updated = await closeSessionDoctorRow(tx, sessionDoctor, { reason: "manual", closedByUserId: userId });
    await tx.insert(queueEvents).values({ tenantId: clinicId, sessionDoctorId: sessionDoctor.id, eventType: "closed", actorUserId: userId });
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "session.close",
      targetType: "session_doctor",
      targetId: sessionDoctor.id,
      requestId: currentRequestId(),
    });

    return sessionDoctorResponse(updated);
  });
}

export async function forceCloseSession(db: Db, userId: string, clinicId: string, sessionDoctorId: string) {
  await requirePermission(db, userId, clinicId, PERM_FORCE_CLOSE);

  return runWithTenant(db, clinicId, async (tx) => {
    const meta = await tenantMeta(tx, clinicId);
    const sessionDoctor = await loadSessionDoctor(tx, sessionDoctorId);
    if (sessionDoctor.status === "closed") {
      return { sessionDoctor: sessionDoctorResponse(sessionDoctor), cancelledCount: 0 };
    }

    const entitlements = resolveEntitlements(meta.packageKey);
    const remaining = await tx.execute(sql`
      SELECT a.id, a.patient_id
      FROM appointments a
      WHERE a.tenant_id = ${clinicId}::uuid
        AND a.doctor_id = ${sessionDoctor.doctorId}::uuid
        AND a.state IN ('Confirmed', 'Reminded', 'CheckedIn')
        AND (a.starts_at AT TIME ZONE ${meta.timezone})::date = (now() AT TIME ZONE ${meta.timezone})::date
      ORDER BY a.starts_at ASC
    `);
    const appts = (remaining as unknown as { rows: Array<{ id: string; patient_id: string }> }).rows;

    for (const appt of appts) {
      await transitionAppointment(tx, {
        appointmentId: appt.id,
        tenantId: clinicId,
        fromStates: FORCE_CLOSE_CANCEL_STATES,
        toState: "CancelledByClinic",
        reason: "session_force_close",
        actorUserId: userId,
      });
      // Drop any live queue entry (S2 table; no-op until the queue exists).
      await tx.update(queueEntries).set({ lane: "cancelled", updatedAt: new Date() }).where(eq(queueEntries.appointmentId, appt.id));
      await notifyForceCancel(tx, clinicId, appt.id, appt.patient_id, entitlements.features.whatsappAutomation);
    }

    const updated = await closeSessionDoctorRow(tx, sessionDoctor, { reason: "force_close", closedByUserId: userId });
    await tx.insert(queueEvents).values({
      tenantId: clinicId,
      sessionDoctorId: sessionDoctor.id,
      eventType: "force_closed",
      actorUserId: userId,
      metadata: { cancelled: appts.length },
    });
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "session.force_close",
      targetType: "session_doctor",
      targetId: sessionDoctor.id,
      requestId: currentRequestId(),
      metadata: { cancelled: appts.length, patientIds: appts.map((a) => a.patient_id) },
    });

    return { sessionDoctor: sessionDoctorResponse(updated), cancelledCount: appts.length };
  });
}

/**
 * Worker entry point for the 12h hard cap. Closes the session only if it is
 * still open and genuinely past the cap (a Category D system action). Safe to
 * run late or twice. Idle-60min auto-close is added in S2.
 */
export async function closeStaleSession(db: Db, tenantId: string, sessionDoctorId: string) {
  return runWithTenant(db, tenantId, async (tx) => {
    const rows = await tx.select().from(sessionDoctors).where(eq(sessionDoctors.id, sessionDoctorId)).limit(1);
    const sessionDoctor = rows[0];
    if (!sessionDoctor || sessionDoctor.status !== "open") {
      return { closed: false as const };
    }

    const expiredResult = await tx.execute(sql`SELECT (now() - ${sessionDoctor.startedAt}) >= interval '${sql.raw(String(SESSION_HARD_CAP_HOURS))} hours' AS expired`);
    const expired = (expiredResult as unknown as { rows: Array<{ expired: boolean }> }).rows[0]?.expired === true;
    if (!expired) {
      return { closed: false as const };
    }

    await closeSessionDoctorRow(tx, sessionDoctor, { reason: "hard_cap", closedByUserId: null });
    await tx.insert(queueEvents).values({ tenantId, sessionDoctorId: sessionDoctor.id, eventType: "hard_cap" });
    await writeAuditLog(tx, {
      tenantId,
      actorUserId: null,
      action: "session.auto_close",
      targetType: "session_doctor",
      targetId: sessionDoctor.id,
      requestId: "job:sessions.auto-close",
      metadata: { reason: "hard_cap" },
    });

    return { closed: true as const };
  });
}

// ---------------------------------------------------------------- helpers

export async function tenantMeta(tx: DbTransaction, tenantId: string) {
  const rows = await tx.select({ timezone: tenants.timezone, packageKey: tenants.packageKey }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  const tenant = rows[0];
  if (!tenant) {
    throw new ApiError(404, "not_found", "Clinic not found");
  }
  return tenant;
}

export async function currentBusinessDate(tx: DbTransaction, timezone: string): Promise<string> {
  const result = await tx.execute(sql`SELECT (now() AT TIME ZONE ${timezone})::date::text AS business_date`);
  return (result as unknown as { rows: Array<{ business_date: string }> }).rows[0]!.business_date;
}

export async function loadDoctorRow(tx: DbTransaction, doctorId: string, opts: { requireActive: boolean }) {
  const rows = await tx
    .select({ id: doctors.id, userId: doctors.userId, displayName: doctors.displayName, status: doctors.status })
    .from(doctors)
    .where(eq(doctors.id, doctorId))
    .limit(1);
  const doctor = rows[0];
  if (!doctor || (opts.requireActive && doctor.status !== "active")) {
    throw new ApiError(404, "not_found", "Doctor not found");
  }
  return doctor;
}

export function assertDoctorOwnership(roleKey: string, userId: string, doctor: { userId: string | null }) {
  // Catalog "own" scope: a doctor may only act on her own clinic session.
  if (roleKey === "doctor" && doctor.userId !== userId) {
    throw new ApiError(403, "forbidden", "Doctors can only manage their own clinic session");
  }
}

async function assertActiveBranch(tx: DbTransaction, branchId: string) {
  const rows = await tx.select({ id: branches.id, status: branches.status }).from(branches).where(eq(branches.id, branchId)).limit(1);
  if (!rows[0] || rows[0].status !== "active") {
    throw new ApiError(404, "not_found", "Branch not found");
  }
}

async function findOrCreateClinicSession(tx: DbTransaction, tenantId: string, branchId: string, businessDate: string) {
  await tx.insert(clinicSessions).values({ tenantId, branchId, businessDate, status: "open" }).onConflictDoNothing();
  const rows = await tx
    .select()
    .from(clinicSessions)
    .where(and(eq(clinicSessions.tenantId, tenantId), eq(clinicSessions.branchId, branchId), eq(clinicSessions.businessDate, businessDate)))
    .limit(1);
  return rows[0]!;
}

async function loadSessionDoctor(tx: DbTransaction, sessionDoctorId: string): Promise<SessionDoctorRow> {
  const rows = await tx.select().from(sessionDoctors).where(eq(sessionDoctors.id, sessionDoctorId)).limit(1);
  const sessionDoctor = rows[0];
  if (!sessionDoctor) {
    throw new ApiError(404, "not_found", "Session not found");
  }
  return sessionDoctor;
}

async function closeSessionDoctorRow(tx: DbTransaction, sessionDoctor: SessionDoctorRow, opts: { reason: string; closedByUserId: string | null }) {
  const rows = await tx
    .update(sessionDoctors)
    .set({ status: "closed", closedAt: new Date(), closeReason: opts.reason, closedByUserId: opts.closedByUserId, updatedAt: new Date() })
    .where(eq(sessionDoctors.id, sessionDoctor.id))
    .returning();
  const updated = rows[0]!;
  await maybeCloseClinicSession(tx, sessionDoctor.sessionId);
  return updated;
}

async function maybeCloseClinicSession(tx: DbTransaction, clinicSessionId: string) {
  const open = await tx
    .select({ id: sessionDoctors.id })
    .from(sessionDoctors)
    .where(and(eq(sessionDoctors.sessionId, clinicSessionId), eq(sessionDoctors.status, "open")))
    .limit(1);
  if (open.length === 0) {
    await tx
      .update(clinicSessions)
      .set({ status: "closed", closedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(clinicSessions.id, clinicSessionId), eq(clinicSessions.status, "open")));
  }
}

async function notifyForceCancel(tx: DbTransaction, tenantId: string, appointmentId: string, patientId: string, automationEnabled: boolean) {
  const phoneResult = await tx.execute(sql`SELECT phone_e164 FROM patient_phones WHERE patient_id = ${patientId}::uuid ORDER BY is_primary DESC LIMIT 1`);
  const phone = (phoneResult as unknown as { rows: Array<{ phone_e164: string }> }).rows[0]?.phone_e164;
  if (!phone) {
    return;
  }
  const message = await recordPatientMessage(tx, {
    tenantId,
    appointmentId,
    patientId,
    recipientPhone: phone,
    templateKey: "appointment_cancelled_clinic",
    category: "patient_touch",
    automationEnabled,
    payload: { appointmentId, reason: "force_close" },
  });
  await enqueue(queues.notificationsWhatsapp, { tenantId, messageId: message.id });
}

async function todaySessionRows(tx: DbTransaction, tenantId: string, businessDate: string) {
  const rows = await tx
    .select({
      id: sessionDoctors.id,
      clinicSessionId: sessionDoctors.sessionId,
      doctorId: sessionDoctors.doctorId,
      doctorName: doctors.displayName,
      branchId: clinicSessions.branchId,
      status: sessionDoctors.status,
      startedByUserId: sessionDoctors.startedByUserId,
      startedAt: sessionDoctors.startedAt,
      closedAt: sessionDoctors.closedAt,
      closeReason: sessionDoctors.closeReason,
    })
    .from(sessionDoctors)
    .innerJoin(clinicSessions, eq(sessionDoctors.sessionId, clinicSessions.id))
    .innerJoin(doctors, eq(sessionDoctors.doctorId, doctors.id))
    .where(and(eq(sessionDoctors.tenantId, tenantId), eq(clinicSessions.businessDate, businessDate)))
    .orderBy(doctors.displayName);

  return rows.map((row) => ({
    id: row.id,
    clinicSessionId: row.clinicSessionId,
    doctorId: row.doctorId,
    doctorName: row.doctorName,
    branchId: row.branchId,
    status: row.status,
    startedByUserId: row.startedByUserId,
    startedAt: row.startedAt.toISOString(),
    closedAt: row.closedAt ? row.closedAt.toISOString() : null,
    closeReason: row.closeReason,
  }));
}

function sessionDoctorResponse(row: SessionDoctorRow) {
  return {
    id: row.id,
    clinicSessionId: row.sessionId,
    doctorId: row.doctorId,
    status: row.status,
    startedByUserId: row.startedByUserId,
    startedAt: row.startedAt.toISOString(),
    closedByUserId: row.closedByUserId,
    closedAt: row.closedAt ? row.closedAt.toISOString() : null,
    closeReason: row.closeReason,
  };
}
