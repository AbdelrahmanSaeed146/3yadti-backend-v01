import { and, desc, eq, sql } from "drizzle-orm";

import { transitionAppointment } from "../appointments/state.js";
import { requirePermission } from "../auth/permissions.js";
import type { Db } from "../db/client.js";
import { clinicSessions, queueEntries, queueEvents, sessionDoctors } from "../db/schema.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";
import {
  assertDoctorOwnership,
  currentBusinessDate,
  loadDoctorRow,
  tenantMeta,
} from "../sessions/service.js";

/**
 * Flow 5 · S2 — the live queue ("the product's heart"). RBAC is the seeded
 * permission catalog (requirePermission); doctor-scoped powers add an ownership
 * check on top.
 *
 * D2 (locked): the appointment state machine stays canonical. `queue_entries`
 * is the per-doctor-session projection that owns the `called` lane, explicit
 * `position` ordering, and the `not_arrived` flag. Every meaningful operator
 * action writes a `queue_events` row (the queue's audit + replay stream).
 *
 * Projection sync (`syncQueue`) reconciles the queue from canonical state on
 * every read/mutation: it materialises a row for each in-play appointment of
 * the doctor today, and self-heals existing rows whose appointment has moved on
 * out-of-band (e.g. a Flow 4 door check-in flipping Confirmed → CheckedIn, which
 * clears `not_arrived`). The one-InConsultation-per-doctor rule is enforced at
 * the DB level (partial unique index on appointments); a racing second seat
 * raises 23505, which we map to 409.
 */

const PERM_VIEW = "appointment.view";
const PERM_CALL_NEXT = "queue.call_next";
const PERM_MARK_SEEN = "queue.mark_seen";
const PERM_NO_SHOW = "appointment.mark_no_show";
const PERM_MANAGE = "queue.manage";

// Appointment states that belong on a doctor's queue for the day.
const IN_PLAY_STATES = "'Confirmed', 'Reminded', 'CheckedIn', 'InConsultation', 'Seen', 'NoShow'";

type Lane = "waiting" | "called" | "in_consultation" | "done" | "no_show" | "cancelled";
type QueueState = "waiting" | "called" | "in_consultation" | "seen" | "no_show" | "cancelled";
type SessionStatus = "not_started" | "in_session" | "closed";

type SessionDoctorRow = typeof sessionDoctors.$inferSelect;
type QueueEntryRow = typeof queueEntries.$inferSelect;

export interface QueueRowView {
  id: string;
  ticket: string;
  patientName: string;
  serviceName: string;
  state: QueueState;
  time: string;
  source: "online" | "phone" | "walkin";
  notArrived: boolean;
  phone: string | null;
  unverifiedPhone: boolean;
  dependent: boolean;
}

export interface QueueView {
  doctorId: string;
  doctorName: string;
  sessionDoctorId: string | null;
  branchId: string | null;
  status: SessionStatus;
  startedAt: string | null;
  businessDate: string;
  rows: QueueRowView[];
}

// ---------------------------------------------------------------- read

export async function getDoctorQueue(db: Db, userId: string, clinicId: string, doctorId: string): Promise<QueueView> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_VIEW);

  return runWithTenant(db, clinicId, async (tx) => {
    const meta = await tenantMeta(tx, clinicId);
    const businessDate = await currentBusinessDate(tx, meta.timezone);
    const doctor = await loadDoctorRow(tx, doctorId, { requireActive: false });
    assertDoctorOwnership(roleKey, userId, doctor); // a doctor sees only her own queue

    const branchId = await primaryBranchId(tx, clinicId);
    const sessionDoctor = await todaySessionDoctor(tx, clinicId, doctorId, businessDate);

    if (sessionDoctor) {
      await syncQueue(tx, clinicId, sessionDoctor, meta.timezone, businessDate);
      const rows = await queueRows(tx, clinicId, sessionDoctor.id, meta.timezone);
      return sessionView(doctor.displayName, doctorId, branchId, sessionDoctor, businessDate, rows);
    }

    // No session yet — show today's bookings as a read-only preview (the
    // "booked today, waiting for Start Clinic" list). No projection rows exist.
    const rows = await previewRows(tx, clinicId, doctorId, businessDate, meta.timezone);
    return {
      doctorId,
      doctorName: doctor.displayName,
      sessionDoctorId: null,
      branchId,
      status: "not_started" as const,
      startedAt: null,
      businessDate,
      rows,
    };
  });
}

// ---------------------------------------------------------------- actions

export async function callNext(db: Db, userId: string, clinicId: string, sessionDoctorId: string): Promise<QueueView> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_CALL_NEXT);

  return runWithTenant(db, clinicId, async (tx) => {
    const { meta, businessDate, sessionDoctor, doctor } = await loadOpenQueueContext(tx, clinicId, sessionDoctorId, roleKey, userId);
    await syncQueue(tx, clinicId, sessionDoctor, meta.timezone, businessDate);

    const occupied = await firstEntry(tx, sessionDoctor.id, sql`qe.lane = 'in_consultation'`);
    if (occupied) {
      // Room busy → notify the next ARRIVED waiting patient (→ called).
      const next = await firstEntry(tx, sessionDoctor.id, sql`qe.lane = 'waiting' AND qe.not_arrived = false AND a.state = 'CheckedIn'`);
      if (next) {
        await tx.update(queueEntries).set({ lane: "called", calledAt: new Date(), updatedAt: new Date() }).where(eq(queueEntries.id, next.id));
        await writeQueueEvent(tx, clinicId, sessionDoctor.id, next.id, "call_next", "waiting", "called", userId, { mode: "notify" });
      }
    } else {
      // Room free → seat the front of the line (a called patient first, else the
      // earliest arrived waiter).
      const seat = await firstEntry(
        tx,
        sessionDoctor.id,
        sql`qe.lane IN ('called', 'waiting') AND qe.not_arrived = false AND a.state = 'CheckedIn'`,
        sql`(qe.lane = 'called') DESC, qe.position ASC`,
      );
      if (seat) {
        await seatPatient(tx, clinicId, sessionDoctor.id, seat, userId, "manual");
      }
    }

    await bumpActivity(tx, sessionDoctor.id);
    const rows = await queueRows(tx, clinicId, sessionDoctor.id, meta.timezone);
    return sessionView(doctor.displayName, sessionDoctor.doctorId, await primaryBranchId(tx, clinicId), sessionDoctor, businessDate, rows);
  });
}

export async function markSeen(db: Db, userId: string, clinicId: string, entryId: string): Promise<QueueView> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_MARK_SEEN);

  return runWithTenant(db, clinicId, async (tx) => {
    const entry = await loadEntry(tx, entryId);
    const { meta, businessDate, sessionDoctor, doctor } = await loadOpenQueueContext(tx, clinicId, entry.sessionDoctorId, roleKey, userId);

    if (entry.lane !== "in_consultation") {
      throw new ApiError(409, "conflict", "No consultation is in progress for this patient.", [{ field: "lane", reason: "not_in_consultation" }]);
    }

    await transitionAppointment(tx, {
      appointmentId: entry.appointmentId,
      tenantId: clinicId,
      fromStates: ["InConsultation"],
      toState: "Seen",
      reason: "queue_mark_seen",
      actorUserId: userId,
    });
    await tx.update(queueEntries).set({ lane: "done", completedAt: new Date(), updatedAt: new Date() }).where(eq(queueEntries.id, entry.id));
    await writeQueueEvent(tx, clinicId, sessionDoctor.id, entry.id, "mark_seen", "in_consultation", "done", userId);

    // The room is now free — an already-called patient (at the door) walks in.
    const promoted = await firstEntry(tx, sessionDoctor.id, sql`qe.lane = 'called' AND a.state = 'CheckedIn'`);
    if (promoted) {
      await seatPatient(tx, clinicId, sessionDoctor.id, promoted, userId, "auto");
    }

    await bumpActivity(tx, sessionDoctor.id);
    const rows = await queueRows(tx, clinicId, sessionDoctor.id, meta.timezone);
    return sessionView(doctor.displayName, sessionDoctor.doctorId, await primaryBranchId(tx, clinicId), sessionDoctor, businessDate, rows);
  });
}

export async function markNoShow(db: Db, userId: string, clinicId: string, entryId: string): Promise<QueueView> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_NO_SHOW);

  return runWithTenant(db, clinicId, async (tx) => {
    const entry = await loadEntry(tx, entryId);
    const { meta, businessDate, sessionDoctor, doctor } = await loadOpenQueueContext(tx, clinicId, entry.sessionDoctorId, roleKey, userId);

    if (entry.lane !== "waiting" && entry.lane !== "called") {
      throw new ApiError(409, "conflict", "Only a waiting patient can be marked no-show.", [{ field: "lane", reason: "not_waiting" }]);
    }

    // No-show is free (no message fires). The patient may be Confirmed/Reminded
    // (never arrived) or CheckedIn (arrived but left) — all are valid origins.
    await transitionAppointment(tx, {
      appointmentId: entry.appointmentId,
      tenantId: clinicId,
      fromStates: ["Confirmed", "Reminded", "CheckedIn"],
      toState: "NoShow",
      reason: "queue_mark_no_show",
      actorUserId: userId,
    });
    await tx.update(queueEntries).set({ lane: "no_show", updatedAt: new Date() }).where(eq(queueEntries.id, entry.id));
    await writeQueueEvent(tx, clinicId, sessionDoctor.id, entry.id, "mark_no_show", entry.lane, "no_show", userId);

    await bumpActivity(tx, sessionDoctor.id);
    const rows = await queueRows(tx, clinicId, sessionDoctor.id, meta.timezone);
    return sessionView(doctor.displayName, sessionDoctor.doctorId, await primaryBranchId(tx, clinicId), sessionDoctor, businessDate, rows);
  });
}

export async function reorderQueue(
  db: Db,
  userId: string,
  clinicId: string,
  sessionDoctorId: string,
  input: { entryId: string; direction: "earlier" | "later" },
): Promise<QueueView> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_MANAGE);

  return runWithTenant(db, clinicId, async (tx) => {
    const { meta, businessDate, sessionDoctor, doctor } = await loadOpenQueueContext(tx, clinicId, sessionDoctorId, roleKey, userId);
    await syncQueue(tx, clinicId, sessionDoctor, meta.timezone, businessDate);

    const ordered = await tx
      .select({ id: queueEntries.id, position: queueEntries.position })
      .from(queueEntries)
      .where(eq(queueEntries.sessionDoctorId, sessionDoctor.id))
      .orderBy(queueEntries.position);

    const index = ordered.findIndex((row) => row.id === input.entryId);
    if (index < 0) {
      throw new ApiError(404, "not_found", "Queue entry not found");
    }
    const neighbour = input.direction === "earlier" ? index - 1 : index + 1;
    if (neighbour >= 0 && neighbour < ordered.length) {
      const a = ordered[index]!;
      const b = ordered[neighbour]!;
      // Swap the two stored positions (robust to non-contiguous gaps).
      await tx.update(queueEntries).set({ position: b.position, updatedAt: new Date() }).where(eq(queueEntries.id, a.id));
      await tx.update(queueEntries).set({ position: a.position, updatedAt: new Date() }).where(eq(queueEntries.id, b.id));
      await writeQueueEvent(tx, clinicId, sessionDoctor.id, a.id, "reorder", null, null, userId, {
        direction: input.direction,
        swappedWith: b.id,
      });
      await bumpActivity(tx, sessionDoctor.id);
    }

    const rows = await queueRows(tx, clinicId, sessionDoctor.id, meta.timezone);
    return sessionView(doctor.displayName, sessionDoctor.doctorId, await primaryBranchId(tx, clinicId), sessionDoctor, businessDate, rows);
  });
}

export async function setNotArrived(
  db: Db,
  userId: string,
  clinicId: string,
  entryId: string,
  notArrived: boolean,
): Promise<QueueView> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_MANAGE);

  return runWithTenant(db, clinicId, async (tx) => {
    const entry = await loadEntry(tx, entryId);
    const { meta, businessDate, sessionDoctor, doctor } = await loadOpenQueueContext(tx, clinicId, entry.sessionDoctorId, roleKey, userId);

    await tx.update(queueEntries).set({ notArrived, updatedAt: new Date() }).where(eq(queueEntries.id, entry.id));
    await writeQueueEvent(tx, clinicId, sessionDoctor.id, entry.id, "not_arrived", null, null, userId, { not_arrived: notArrived });

    await bumpActivity(tx, sessionDoctor.id);
    const rows = await queueRows(tx, clinicId, sessionDoctor.id, meta.timezone);
    return sessionView(doctor.displayName, sessionDoctor.doctorId, await primaryBranchId(tx, clinicId), sessionDoctor, businessDate, rows);
  });
}

// ---------------------------------------------------------------- projection

async function syncQueue(tx: DbTransaction, tenantId: string, sessionDoctor: SessionDoctorRow, timezone: string, businessDate: string) {
  // 1) Materialise a queue entry for every in-play appointment of this doctor
  //    today that doesn't have one yet. New rows are appended after the current
  //    max position, ordered by appointment time.
  const maxResult = await tx.execute(
    sql`SELECT COALESCE(max(position), 0)::int AS m FROM queue_entries WHERE session_doctor_id = ${sessionDoctor.id}::uuid`,
  );
  const base = (maxResult as unknown as { rows: Array<{ m: number }> }).rows[0]?.m ?? 0;

  await tx.execute(sql`
    INSERT INTO queue_entries (tenant_id, session_doctor_id, appointment_id, lane, position, not_arrived, checked_in_at)
    SELECT
      ${tenantId}::uuid,
      ${sessionDoctor.id}::uuid,
      a.id,
      CASE a.state
        WHEN 'InConsultation' THEN 'in_consultation'
        WHEN 'Seen' THEN 'done'
        WHEN 'NoShow' THEN 'no_show'
        ELSE 'waiting'
      END,
      ${base} + row_number() OVER (ORDER BY a.starts_at ASC, a.ticket_number ASC NULLS LAST),
      (a.state IN ('Confirmed', 'Reminded')),
      now()
    FROM appointments a
    WHERE a.tenant_id = ${tenantId}::uuid
      AND a.doctor_id = ${sessionDoctor.doctorId}::uuid
      AND a.state IN (${sql.raw(IN_PLAY_STATES)})
      AND (a.starts_at AT TIME ZONE ${timezone})::date = ${businessDate}::date
      AND NOT EXISTS (SELECT 1 FROM queue_entries qe WHERE qe.appointment_id = a.id)
  `);

  // 2) Self-heal: push existing entries forward to match canonical state when
  //    the appointment moved on out-of-band (door check-in, cancellation, the
  //    nightly sweep). Arrival (CheckedIn+) always clears not_arrived.
  await tx.execute(sql`
    UPDATE queue_entries qe SET
      lane = CASE
        WHEN a.state = 'InConsultation' THEN 'in_consultation'
        WHEN a.state = 'Seen' THEN 'done'
        WHEN a.state = 'NoShow' THEN 'no_show'
        WHEN a.state IN ('CancelledByClinic', 'CancelledByPatient', 'Rescheduled') THEN 'cancelled'
        ELSE qe.lane
      END,
      not_arrived = CASE WHEN a.state IN ('CheckedIn', 'InConsultation', 'Seen') THEN false ELSE qe.not_arrived END,
      updated_at = now()
    FROM appointments a
    WHERE qe.appointment_id = a.id
      AND qe.session_doctor_id = ${sessionDoctor.id}::uuid
      AND (
        (a.state = 'InConsultation' AND qe.lane <> 'in_consultation') OR
        (a.state = 'Seen' AND qe.lane <> 'done') OR
        (a.state = 'NoShow' AND qe.lane <> 'no_show') OR
        (a.state IN ('CancelledByClinic', 'CancelledByPatient', 'Rescheduled') AND qe.lane <> 'cancelled') OR
        (a.state IN ('CheckedIn', 'InConsultation', 'Seen') AND qe.not_arrived = true)
      )
  `);
}

async function seatPatient(
  tx: DbTransaction,
  tenantId: string,
  sessionDoctorId: string,
  entry: { id: string; appointmentId: string; lane: string },
  userId: string,
  mode: "manual" | "auto",
) {
  try {
    await transitionAppointment(tx, {
      appointmentId: entry.appointmentId,
      tenantId,
      fromStates: ["CheckedIn"],
      toState: "InConsultation",
      reason: "queue_call_next",
      actorUserId: userId,
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new ApiError(409, "conflict", "Another patient is already in consultation for this doctor.", [{ field: "doctor", reason: "in_consultation" }]);
    }
    throw error;
  }
  await tx
    .update(queueEntries)
    .set({ lane: "in_consultation", consultationStartedAt: new Date(), updatedAt: new Date() })
    .where(eq(queueEntries.id, entry.id));
  await writeQueueEvent(tx, tenantId, sessionDoctorId, entry.id, "call_next", entry.lane, "in_consultation", userId, { mode: mode === "auto" ? "seat_auto" : "seat" });
}

// ---------------------------------------------------------------- reads (rows)

async function queueRows(tx: DbTransaction, tenantId: string, sessionDoctorId: string, timezone: string): Promise<QueueRowView[]> {
  const result = await tx.execute(sql`
    SELECT
      qe.id,
      qe.lane,
      qe.not_arrived,
      a.ticket_number,
      a.state,
      a.source,
      to_char(a.starts_at AT TIME ZONE ${timezone}, 'HH24:MI') AS time,
      p.display_name AS patient_name,
      s.name AS service_name,
      (SELECT phone_e164 FROM patient_phones pp WHERE pp.patient_id = a.patient_id ORDER BY is_primary DESC LIMIT 1) AS phone,
      (
        EXISTS (SELECT 1 FROM walkin_verification_events w WHERE w.appointment_id = a.id AND w.event_type = 'skip_otp')
        AND NOT EXISTS (SELECT 1 FROM walkin_verification_events w WHERE w.appointment_id = a.id AND w.event_type = 'verified')
      ) AS unverified_phone
    FROM queue_entries qe
    JOIN appointments a ON a.id = qe.appointment_id
    JOIN patients p ON p.id = a.patient_id
    LEFT JOIN services s ON s.id = a.service_id
    WHERE qe.tenant_id = ${tenantId}::uuid AND qe.session_doctor_id = ${sessionDoctorId}::uuid
    ORDER BY qe.position ASC
  `);
  const rows = (result as unknown as { rows: RawRow[] }).rows;
  return rows.map((row) => mapRow(row, laneToState(row.lane as Lane), Boolean(row.not_arrived)));
}

async function previewRows(tx: DbTransaction, tenantId: string, doctorId: string, businessDate: string, timezone: string): Promise<QueueRowView[]> {
  const result = await tx.execute(sql`
    SELECT
      a.id,
      a.ticket_number,
      a.state,
      a.source,
      to_char(a.starts_at AT TIME ZONE ${timezone}, 'HH24:MI') AS time,
      p.display_name AS patient_name,
      s.name AS service_name,
      (SELECT phone_e164 FROM patient_phones pp WHERE pp.patient_id = a.patient_id ORDER BY is_primary DESC LIMIT 1) AS phone
    FROM appointments a
    JOIN patients p ON p.id = a.patient_id
    LEFT JOIN services s ON s.id = a.service_id
    WHERE a.tenant_id = ${tenantId}::uuid
      AND a.doctor_id = ${doctorId}::uuid
      AND a.state IN ('Confirmed', 'Reminded', 'CheckedIn')
      AND (a.starts_at AT TIME ZONE ${timezone})::date = ${businessDate}::date
    ORDER BY a.starts_at ASC, a.ticket_number ASC NULLS LAST
  `);
  const rows = (result as unknown as { rows: RawRow[] }).rows;
  return rows.map((row) => mapRow(row, "waiting", row.state === "Confirmed" || row.state === "Reminded"));
}

interface RawRow {
  id: string;
  lane?: string;
  not_arrived?: boolean;
  ticket_number: number | null;
  state: string;
  source: string | null;
  time: string | null;
  patient_name: string | null;
  service_name: string | null;
  phone: string | null;
  unverified_phone?: boolean;
}

function mapRow(row: RawRow, state: QueueState, notArrived: boolean): QueueRowView {
  return {
    id: row.id,
    ticket: row.ticket_number != null ? String(row.ticket_number) : "—",
    patientName: row.patient_name ?? "—",
    serviceName: row.service_name ?? "—",
    state,
    time: row.time ?? "",
    source: mapSource(row.source),
    notArrived,
    phone: row.phone ?? null,
    unverifiedPhone: Boolean(row.unverified_phone),
    dependent: false,
  };
}

// ---------------------------------------------------------------- helpers

interface QueueContext {
  meta: Awaited<ReturnType<typeof tenantMeta>>;
  businessDate: string;
  sessionDoctor: SessionDoctorRow;
  doctor: Awaited<ReturnType<typeof loadDoctorRow>>;
}

async function loadOpenQueueContext(
  tx: DbTransaction,
  clinicId: string,
  sessionDoctorId: string,
  roleKey: string,
  userId: string,
): Promise<QueueContext> {
  const meta = await tenantMeta(tx, clinicId);
  const businessDate = await currentBusinessDate(tx, meta.timezone);
  const sessionDoctor = await loadSessionDoctor(tx, sessionDoctorId);
  const doctor = await loadDoctorRow(tx, sessionDoctor.doctorId, { requireActive: false });
  assertDoctorOwnership(roleKey, userId, doctor);
  if (sessionDoctor.status !== "open") {
    throw new ApiError(409, "conflict", "This clinic session is closed.", [{ field: "session", reason: "closed" }]);
  }
  return { meta, businessDate, sessionDoctor, doctor };
}

async function todaySessionDoctor(tx: DbTransaction, tenantId: string, doctorId: string, businessDate: string): Promise<SessionDoctorRow | null> {
  const rows = await tx
    .select()
    .from(sessionDoctors)
    .innerJoin(clinicSessions, eq(sessionDoctors.sessionId, clinicSessions.id))
    .where(and(eq(sessionDoctors.tenantId, tenantId), eq(sessionDoctors.doctorId, doctorId), eq(clinicSessions.businessDate, businessDate)))
    .orderBy(desc(sessionDoctors.startedAt))
    .limit(1);
  return rows[0]?.session_doctors ?? null;
}

async function loadSessionDoctor(tx: DbTransaction, sessionDoctorId: string): Promise<SessionDoctorRow> {
  const rows = await tx.select().from(sessionDoctors).where(eq(sessionDoctors.id, sessionDoctorId)).limit(1);
  const sessionDoctor = rows[0];
  if (!sessionDoctor) {
    throw new ApiError(404, "not_found", "Session not found");
  }
  return sessionDoctor;
}

async function loadEntry(tx: DbTransaction, entryId: string): Promise<QueueEntryRow> {
  const rows = await tx.select().from(queueEntries).where(eq(queueEntries.id, entryId)).limit(1);
  const entry = rows[0];
  if (!entry) {
    throw new ApiError(404, "not_found", "Queue entry not found");
  }
  return entry;
}

async function firstEntry(
  tx: DbTransaction,
  sessionDoctorId: string,
  predicate: ReturnType<typeof sql>,
  order: ReturnType<typeof sql> = sql`qe.position ASC`,
): Promise<{ id: string; appointmentId: string; lane: string } | null> {
  const result = await tx.execute(sql`
    SELECT qe.id, qe.appointment_id, qe.lane
    FROM queue_entries qe
    JOIN appointments a ON a.id = qe.appointment_id
    WHERE qe.session_doctor_id = ${sessionDoctorId}::uuid AND (${predicate})
    ORDER BY ${order}
    LIMIT 1
  `);
  const row = (result as unknown as { rows: Array<{ id: string; appointment_id: string; lane: string }> }).rows[0];
  return row ? { id: row.id, appointmentId: row.appointment_id, lane: row.lane } : null;
}

async function primaryBranchId(tx: DbTransaction, tenantId: string): Promise<string | null> {
  const result = await tx.execute(sql`
    SELECT id FROM branches
    WHERE tenant_id = ${tenantId}::uuid AND status = 'active'
    ORDER BY is_primary DESC, created_at ASC
    LIMIT 1
  `);
  return (result as unknown as { rows: Array<{ id: string }> }).rows[0]?.id ?? null;
}

async function bumpActivity(tx: DbTransaction, sessionDoctorId: string) {
  await tx.update(sessionDoctors).set({ lastActivityAt: new Date(), updatedAt: new Date() }).where(eq(sessionDoctors.id, sessionDoctorId));
}

async function writeQueueEvent(
  tx: DbTransaction,
  tenantId: string,
  sessionDoctorId: string,
  queueEntryId: string | null,
  eventType: string,
  fromLane: string | null,
  toLane: string | null,
  actorUserId: string,
  metadata: Record<string, unknown> = {},
) {
  await tx.insert(queueEvents).values({ tenantId, sessionDoctorId, queueEntryId, eventType, fromLane, toLane, actorUserId, metadata });
}

function sessionView(
  doctorName: string,
  doctorId: string,
  branchId: string | null,
  sessionDoctor: SessionDoctorRow,
  businessDate: string,
  rows: QueueRowView[],
): QueueView {
  return {
    doctorId,
    doctorName,
    sessionDoctorId: sessionDoctor.id,
    branchId,
    status: sessionDoctor.status === "open" ? "in_session" : "closed",
    startedAt: sessionDoctor.startedAt.toISOString(),
    businessDate,
    rows,
  };
}

function laneToState(lane: Lane): QueueState {
  return lane === "done" ? "seen" : lane;
}

function mapSource(source: string | null): "online" | "phone" | "walkin" {
  if (!source) return "online";
  if (source.includes("walk")) return "walkin";
  if (source.includes("phone") || source.includes("operator") || source.includes("manual")) return "phone";
  return "online";
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "23505";
}
