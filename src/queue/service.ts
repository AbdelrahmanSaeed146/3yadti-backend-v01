import { and, desc, eq, sql } from "drizzle-orm";

import { transitionAppointment } from "../appointments/state.js";
import { writeAuditLog } from "../audit/service.js";
import { normalizePhoneToE164 } from "../auth/phone.js";
import { hasPermission, requirePermission } from "../auth/permissions.js";
import { resolveEntitlements } from "../billing/entitlements.js";
import { isSlotConflict, nextTicketNumber, resolvePriceEgp } from "../booking/service.js";
import type { Db } from "../db/client.js";
import { appointments, appointmentStateEvents, clinicSessions, queueEntries, queueEvents, services, sessionDoctors, walkinVerificationEvents } from "../db/schema.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { getRequestContext } from "../http/middleware/request-context.js";
import { ApiError } from "../http/errors.js";
import { enqueue } from "../jobs/scheduler.js";
import { queues } from "../jobs/queues.js";
import { recordPatientMessage } from "../notifications/service.js";
import { resolveWalkinPatient } from "../patients/service.js";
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
const PERM_WALKIN_ADD = "walkin.add";
const PERM_WALKIN_SKIP_OTP = "walkin.skip_otp";
const PERM_DELAY = "delay.broadcast";

export type WalkinPlacement = "end" | "gap" | "pick";

export interface WalkinInput {
  name: string;
  phone: string;
  skipOtp: boolean;
  serviceId: string;
  placement: WalkinPlacement;
}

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

/**
 * Flow 5 (P4.4 #6) — the over-run alert. When the patient currently in
 * consultation has been in the room ~30 min past the service's expected
 * duration, the board surfaces a one-time alert to reception + the owner.
 */
export interface OverRun {
  /** Whole minutes the current consultation is past its expected end (>= threshold). */
  minutes: number;
  /** Waiting + called patients who will be delayed by the over-run. */
  waitingCount: number;
  /** The over-running consultation's ticket (for display). */
  ticket: string;
  /** Stable id of the in-consultation entry (lets the client alert once per consultation). */
  entryId: string;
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
  /** Set only for reception + owner when the live consultation is >= 30 min over. */
  overRun: OverRun | null;
}

// P4.4 #6 / P9: the system raises the over-run alert once the live consultation
// runs ~30 minutes past its expected end (service duration). "~30 min" is the
// product threshold; humans decide whether to broadcast.
const OVERRUN_THRESHOLD_MINUTES = 30;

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
      // The over-run alert is for reception + the owner only — never the doctor
      // (she's in the room) and not the ops manager (P4.4 #6 / P9).
      const overRun = canSeeOverRun(roleKey) ? await loadOverRun(tx, sessionDoctor.id) : null;
      return sessionView(doctor.displayName, doctorId, branchId, sessionDoctor, businessDate, rows, overRun);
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
      overRun: null,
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

// ---------------------------------------------------------------- walk-ins

/**
 * Flow 5 · S3 — register a walk-in. A walk-in is a patient physically at the
 * desk with no booking: it creates a loginable account (by phone), a `walk_in`
 * appointment, and a queue entry, then drops straight onto the live board as
 * CheckedIn (arrived — not_arrived false).
 *
 * Two product laws are encoded here:
 *  • Skip-OTP leaves the number UNVERIFIED — a `skip_otp` walkin_verification
 *    event is the durable trail and nothing ever messages it until a later
 *    `verified` event (§0 noise law). A normal walk-in is verified at the desk.
 *  • A walk-in owns a QUEUE POSITION, not a time block: the appointment is
 *    zero-duration ([now, now) is empty), so it never trips the per-doctor
 *    range-overlap EXCLUDE constraint and never displaces a booked slot. Queue
 *    placement is full operator control (end / next-gap), but "next gap" sits
 *    AFTER the in-consultation patient — confirmed bookings are never bumped.
 */
export async function addWalkin(
  db: Db,
  userId: string,
  clinicId: string,
  sessionDoctorId: string,
  input: WalkinInput,
): Promise<QueueView> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_WALKIN_ADD);

  const phoneE164 = normalizePhoneToE164(input.phone);
  if (!phoneE164) {
    throw new ApiError(422, "validation_error", "Enter a valid phone number.", [{ field: "phone", reason: "invalid" }]);
  }
  const name = input.name.trim();
  if (!name) {
    throw new ApiError(422, "validation_error", "Enter the walk-in's name.", [{ field: "name", reason: "required" }]);
  }

  return runWithTenant(db, clinicId, async (tx) => {
    const { meta, businessDate, sessionDoctor, doctor } = await loadOpenQueueContext(tx, clinicId, sessionDoctorId, roleKey, userId);

    // Skip-OTP is a power gated on top of walkin.add.
    if (input.skipOtp && !(await hasPermission(tx, roleKey, PERM_WALKIN_SKIP_OTP))) {
      throw new ApiError(403, "forbidden", "You do not have permission to skip phone verification.");
    }

    await loadTenantService(tx, clinicId, input.serviceId);
    const branchId = await sessionBranchId(tx, sessionDoctor.sessionId);

    await syncQueue(tx, clinicId, sessionDoctor, meta.timezone, businessDate);

    const patient = await resolveWalkinPatient(tx, clinicId, { name, phoneE164, skipVerification: input.skipOtp }, "walkin");

    const now = new Date();
    const ticketNumber = await nextTicketNumber(tx, branchId, now, meta.timezone);
    const priceSnapshotEgp = await resolvePriceEgp(tx, sessionDoctor.doctorId, input.serviceId);

    let appointmentId: string;
    try {
      const inserted = await tx
        .insert(appointments)
        .values({
          tenantId: clinicId,
          branchId,
          doctorId: sessionDoctor.doctorId,
          serviceId: input.serviceId,
          patientId: patient.patientId,
          guardianUserId: patient.guardianUserId,
          source: "walk_in",
          state: "CheckedIn",
          startsAt: now,
          endsAt: now,
          ticketNumber,
          priceSnapshotEgp,
        })
        .returning({ id: appointments.id });
      appointmentId = inserted[0]!.id;
    } catch (error) {
      if (isSlotConflict(error)) {
        throw new ApiError(409, "conflict", "That slot was just taken.", [{ field: "slot", reason: "slot_taken" }]);
      }
      throw error;
    }

    await tx.insert(appointmentStateEvents).values({
      tenantId: clinicId,
      appointmentId,
      fromState: null,
      toState: "CheckedIn",
      reason: "walkin_added",
      actorUserId: userId,
    });

    await tx.insert(walkinVerificationEvents).values({
      tenantId: clinicId,
      appointmentId,
      patientId: patient.patientId,
      phoneE164,
      eventType: input.skipOtp ? "skip_otp" : "verified",
      actorUserId: userId,
    });

    const position = await placeWalkin(tx, sessionDoctor.id, input.placement);
    const entryRows = await tx
      .insert(queueEntries)
      .values({
        tenantId: clinicId,
        sessionDoctorId: sessionDoctor.id,
        appointmentId,
        lane: "waiting",
        position,
        notArrived: false,
        checkedInAt: now,
      })
      .returning({ id: queueEntries.id });
    const entryId = entryRows[0]!.id;

    await writeQueueEvent(tx, clinicId, sessionDoctor.id, entryId, "walkin_added", null, "waiting", userId, {
      source: "walk_in",
      skip_otp: input.skipOtp,
      ticket: ticketNumber,
      service_id: input.serviceId,
      placement: input.placement,
    });
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "walkin.add",
      targetType: "appointment",
      targetId: appointmentId,
      requestId: getRequestContext()?.requestId ?? "system",
      metadata: { skipOtp: input.skipOtp, doctorId: sessionDoctor.doctorId, serviceId: input.serviceId, ticketNumber },
    });

    await bumpActivity(tx, sessionDoctor.id);
    const rows = await queueRows(tx, clinicId, sessionDoctor.id, meta.timezone);
    return sessionView(doctor.displayName, sessionDoctor.doctorId, branchId, sessionDoctor, businessDate, rows);
  });
}

/**
 * Resolve a walk-in's queue position. "end" appends after the current max;
 * "gap" inserts right after the in-consultation patient (or at the front if the
 * room is free), shifting later entries up by one. "pick" has no manual-placement
 * UI in the MVP drawer, so it behaves as "end".
 */
async function placeWalkin(tx: DbTransaction, sessionDoctorId: string, placement: WalkinPlacement): Promise<number> {
  if (placement === "gap") {
    const consultResult = await tx.execute(sql`
      SELECT position FROM queue_entries
      WHERE session_doctor_id = ${sessionDoctorId}::uuid AND lane = 'in_consultation'
      ORDER BY position ASC LIMIT 1
    `);
    const consultPos = (consultResult as unknown as { rows: Array<{ position: number }> }).rows[0]?.position;

    let target: number;
    if (consultPos != null) {
      target = consultPos + 1;
    } else {
      const frontResult = await tx.execute(
        sql`SELECT COALESCE(min(position), 1)::int AS p FROM queue_entries WHERE session_doctor_id = ${sessionDoctorId}::uuid`,
      );
      target = (frontResult as unknown as { rows: Array<{ p: number }> }).rows[0]?.p ?? 1;
    }

    await tx.execute(sql`
      UPDATE queue_entries SET position = position + 1, updated_at = now()
      WHERE session_doctor_id = ${sessionDoctorId}::uuid AND position >= ${target}
    `);
    return target;
  }

  const maxResult = await tx.execute(
    sql`SELECT COALESCE(max(position), 0)::int AS m FROM queue_entries WHERE session_doctor_id = ${sessionDoctorId}::uuid`,
  );
  return ((maxResult as unknown as { rows: Array<{ m: number }> }).rows[0]?.m ?? 0) + 1;
}

async function loadTenantService(tx: DbTransaction, tenantId: string, serviceId: string) {
  const rows = await tx
    .select({ id: services.id, status: services.status })
    .from(services)
    .where(and(eq(services.id, serviceId), eq(services.tenantId, tenantId)))
    .limit(1);
  if (!rows[0]) {
    throw new ApiError(404, "not_found", "Service not found");
  }
  return rows[0];
}

async function sessionBranchId(tx: DbTransaction, clinicSessionId: string): Promise<string> {
  const rows = await tx.select({ branchId: clinicSessions.branchId }).from(clinicSessions).where(eq(clinicSessions.id, clinicSessionId)).limit(1);
  const branchId = rows[0]?.branchId;
  if (!branchId) {
    throw new ApiError(404, "not_found", "Branch not found");
  }
  return branchId;
}

// ---------------------------------------------------------------- delay broadcast

export interface DelayRecipient {
  name: string;
  phone: string;
  /** True only when an automated WhatsApp message was actually queued for this
   *  patient (verified phone + the clinic's tier sends automation). Otherwise
   *  the operator must call them — Free tier, or an unverified walk-in number. */
  notified: boolean;
}

export interface DelayBroadcastResult {
  delayMinutes: number;
  /** Waiting + called patients with a phone (the queue impact). */
  affectedCount: number;
  /** Automated messages actually queued (verified phone + paid tier). */
  messagedCount: number;
  automationEnabled: boolean;
  recipients: DelayRecipient[];
}

/**
 * Flow 5 · S4 — the doctor's ONE money power (P4.7): broadcast "the doctor is
 * running ~N min late" to her own queue. Every WAITING/CALLED patient with a
 * VERIFIED phone gets one patient-touch message (the §0 noise law: a skip-OTP
 * walk-in's unverified number is NEVER auto-messaged); on Free the tier can't
 * auto-send, so those patients come back as a "call them" list. The broadcast is
 * recorded as an append-only `delay_broadcast` queue_event whose `delay_minutes`
 * is the session's live delay — the patient manage-link/arrival pages read it as
 * the "running ~N min late" badge (no separate column needed). RBAC: owner /
 * manager / reception / doctor-own (delay.broadcast).
 */
export async function addDelayBroadcast(
  db: Db,
  userId: string,
  clinicId: string,
  sessionDoctorId: string,
  delayMinutes: number,
): Promise<DelayBroadcastResult> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_DELAY);
  if (!Number.isInteger(delayMinutes) || delayMinutes < 1 || delayMinutes > 240) {
    throw new ApiError(422, "validation_error", "Enter a delay between 1 and 240 minutes.", [{ field: "delay_minutes", reason: "out_of_range" }]);
  }

  return runWithTenant(db, clinicId, async (tx) => {
    const { meta, businessDate, sessionDoctor } = await loadOpenQueueContext(tx, clinicId, sessionDoctorId, roleKey, userId);
    await syncQueue(tx, clinicId, sessionDoctor, meta.timezone, businessDate);

    const entitlements = resolveEntitlements(meta.packageKey);
    const automationEnabled = entitlements.features.whatsappAutomation;

    // Waiting + called patients (still expecting to be seen). The chosen phone is
    // the patient's primary; a phone is only AUTO-messaged when verified.
    const result = await tx.execute(sql`
      SELECT
        qe.appointment_id,
        a.patient_id,
        p.display_name AS name,
        pp.phone_e164 AS phone,
        (pp.verified_at IS NOT NULL) AS verified
      FROM queue_entries qe
      JOIN appointments a ON a.id = qe.appointment_id
      JOIN patients p ON p.id = a.patient_id
      LEFT JOIN LATERAL (
        SELECT phone_e164, verified_at FROM patient_phones
        WHERE patient_id = a.patient_id ORDER BY is_primary DESC, verified_at DESC NULLS LAST LIMIT 1
      ) pp ON true
      WHERE qe.session_doctor_id = ${sessionDoctor.id}::uuid
        AND qe.lane IN ('waiting', 'called')
      ORDER BY qe.position ASC
    `);
    const rows = (result as unknown as {
      rows: Array<{ appointment_id: string; patient_id: string; name: string | null; phone: string | null; verified: boolean }>;
    }).rows;

    const recipients: DelayRecipient[] = [];
    let messagedCount = 0;
    for (const row of rows) {
      if (!row.phone) {
        continue;
      }
      // §0 noise law: never auto-message an unverified number. A verified number
      // still only SENDS on a paid tier (recordPatientMessage marks it 'skipped'
      // on Free); we enqueue only the rows that actually queued.
      if (row.verified) {
        const message = await recordPatientMessage(tx, {
          tenantId: clinicId,
          appointmentId: row.appointment_id,
          patientId: row.patient_id,
          recipientPhone: row.phone,
          templateKey: "appointment_delayed",
          category: "patient_touch",
          automationEnabled,
          payload: { delayMinutes, appointmentId: row.appointment_id },
        });
        if (message.status === "queued") {
          await enqueue(queues.notificationsWhatsapp, { tenantId: clinicId, messageId: message.id });
          messagedCount += 1;
        }
      }
      recipients.push({ name: row.name ?? "—", phone: row.phone, notified: row.verified && automationEnabled });
    }

    await writeQueueEvent(tx, clinicId, sessionDoctor.id, null, "delay_broadcast", null, null, userId, {
      delay_minutes: delayMinutes,
      affected_count: recipients.length,
      messaged_count: messagedCount,
    });
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "delay.broadcast",
      targetType: "session_doctor",
      targetId: sessionDoctor.id,
      requestId: getRequestContext()?.requestId ?? "system",
      metadata: { delayMinutes, affectedCount: recipients.length, messagedCount, doctorId: sessionDoctor.doctorId },
    });
    await bumpActivity(tx, sessionDoctor.id);

    return { delayMinutes, affectedCount: recipients.length, messagedCount, automationEnabled, recipients };
  });
}

// ---------------------------------------------------------------- live stream (SSE)

/**
 * Flow 5 · S5 — authorize an operator to observe a queue's change stream.
 * Same RBAC as the board read (appointment.view + doctor-own); returns the bits
 * the cheap signature poll needs. Does NOT require the session to be open — a
 * client can keep watching through a close (the signature flips and the client
 * refetches the closed board).
 */
export async function authorizeQueueStream(
  db: Db,
  userId: string,
  clinicId: string,
  sessionDoctorId: string,
): Promise<{ doctorId: string; timezone: string; businessDate: string }> {
  const { roleKey } = await requirePermission(db, userId, clinicId, PERM_VIEW);
  return runWithTenant(db, clinicId, async (tx) => {
    const meta = await tenantMeta(tx, clinicId);
    const businessDate = await currentBusinessDate(tx, meta.timezone);
    const sessionDoctor = await loadSessionDoctor(tx, sessionDoctorId);
    const doctor = await loadDoctorRow(tx, sessionDoctor.doctorId, { requireActive: false });
    assertDoctorOwnership(roleKey, userId, doctor);
    return { doctorId: sessionDoctor.doctorId, timezone: meta.timezone, businessDate };
  });
}

/**
 * A cheap, read-only fingerprint of everything that should make a watching
 * operator refetch the board: the session row, the queue entries (count +
 * latest touch), today's canonical appointment set+states for the doctor (so an
 * out-of-band Flow-4 door check-in shows up even before the projection syncs),
 * the latest queue event (call-next / delay broadcast / close …), and an
 * over-run flag that flips the moment the live consultation crosses 30 min past
 * its expected end (so the over-run alert surfaces even with a healthy SSE — no
 * other change would otherwise fire). The handler emits a `change` only when
 * this string differs.
 */
export async function queueSignature(
  db: Db,
  clinicId: string,
  sessionDoctorId: string,
  doctorId: string,
  timezone: string,
  businessDate: string,
): Promise<string> {
  return runWithTenant(db, clinicId, async (tx) => {
    const result = await tx.execute(sql`
      SELECT md5(
        coalesce((SELECT sd.status || ':' || extract(epoch from sd.updated_at)::text FROM session_doctors sd WHERE sd.id = ${sessionDoctorId}::uuid), '') || '|' ||
        coalesce((SELECT count(*)::text || ':' || coalesce(max(extract(epoch from qe.updated_at))::text, '0') FROM queue_entries qe WHERE qe.session_doctor_id = ${sessionDoctorId}::uuid), '') || '|' ||
        coalesce((SELECT string_agg(a.id::text || a.state, ',' ORDER BY a.id)
                  FROM appointments a
                  WHERE a.tenant_id = ${clinicId}::uuid AND a.doctor_id = ${doctorId}::uuid
                    AND (a.starts_at AT TIME ZONE ${timezone})::date = ${businessDate}::date
                    AND a.state IN (${sql.raw(IN_PLAY_STATES)})), '') || '|' ||
        coalesce((SELECT max(extract(epoch from qev.created_at))::text FROM queue_events qev WHERE qev.session_doctor_id = ${sessionDoctorId}::uuid), '0') || '|' ||
        coalesce((SELECT (now() > qe.consultation_started_at + make_interval(mins => s.duration_minutes + ${OVERRUN_THRESHOLD_MINUTES}))::text
                  FROM queue_entries qe
                  JOIN appointments a ON a.id = qe.appointment_id
                  JOIN services s ON s.id = a.service_id
                  WHERE qe.session_doctor_id = ${sessionDoctorId}::uuid
                    AND qe.lane = 'in_consultation'
                    AND qe.consultation_started_at IS NOT NULL
                  ORDER BY qe.position ASC LIMIT 1), 'f')
      ) AS sig
    `);
    return (result as unknown as { rows: Array<{ sig: string }> }).rows[0]?.sig ?? "";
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

// The over-run alert goes to reception + the owner only — never the doctor (she
// is busy in the room) and not the ops manager (P4.4 #6 / P9).
function canSeeOverRun(roleKey: string): boolean {
  return roleKey === "owner" || roleKey === "reception";
}

/**
 * P4.4 #6 — over-run detection. When the patient currently in consultation has
 * been in the room ~30 min past the service's expected duration, raise a
 * one-time alert. Derived read-only from `consultation_started_at` + the
 * service duration (no job, no stored state). Returns null when no one is in
 * consultation, the start time is unknown (e.g. an out-of-band InConsultation
 * that never went through call-next), or the over-run is under the threshold.
 */
async function loadOverRun(tx: DbTransaction, sessionDoctorId: string): Promise<OverRun | null> {
  const result = await tx.execute(sql`
    SELECT
      qe.id AS entry_id,
      a.ticket_number,
      floor(EXTRACT(EPOCH FROM (now() - (qe.consultation_started_at + make_interval(mins => s.duration_minutes)))) / 60)::int AS over_minutes,
      (SELECT count(*)::int FROM queue_entries w
        WHERE w.session_doctor_id = qe.session_doctor_id AND w.lane IN ('waiting', 'called')) AS waiting_count
    FROM queue_entries qe
    JOIN appointments a ON a.id = qe.appointment_id
    JOIN services s ON s.id = a.service_id
    WHERE qe.session_doctor_id = ${sessionDoctorId}::uuid
      AND qe.lane = 'in_consultation'
      AND qe.consultation_started_at IS NOT NULL
    ORDER BY qe.position ASC
    LIMIT 1
  `);
  const row = (result as unknown as {
    rows: Array<{ entry_id: string; ticket_number: number | null; over_minutes: number | null; waiting_count: number }>;
  }).rows[0];
  if (!row || row.over_minutes == null || row.over_minutes < OVERRUN_THRESHOLD_MINUTES) {
    return null;
  }
  return {
    minutes: row.over_minutes,
    waitingCount: row.waiting_count,
    ticket: row.ticket_number != null ? String(row.ticket_number) : "—",
    entryId: row.entry_id,
  };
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
  overRun: OverRun | null = null,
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
    overRun,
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
