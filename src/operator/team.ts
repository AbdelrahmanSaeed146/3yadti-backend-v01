import { and, eq, gte, ne, notInArray, sql } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { appointments, appointmentStateEvents, clinicMemberships, doctors, tenants, userPhones, users } from "../db/schema.js";
import { type DbTransaction, runWithTenant, runWithUser } from "../db/tenant.js";
import { requirePermission, withPermission } from "../auth/permissions.js";
import { writeAuditLog } from "../audit/service.js";
import { ensureUserByPhoneInTransaction } from "../auth/service.js";
import { cancelAppointmentInTx } from "../bookings/service.js";
import { resolveEntitlements } from "../billing/entitlements.js";
import { recordTeamMessage } from "../notifications/service.js";
import { enqueue } from "../jobs/scheduler.js";
import { queues } from "../jobs/queues.js";
import { getRequestContext } from "../http/middleware/request-context.js";
import { ApiError } from "../http/errors.js";

/* ============================================================
   Operator team management (TM-01) + invite accept (OPR-02) +
   doctor-departure resolution (M-LEAVE-DR).

   Gates (PERMISSIONS_SEED_CATALOG §5):
     · team.view  → owner + manager (read the roster)
     · team.manage → owner only (invite / change-role / remove)
   Invite creates a REAL loginable account (find-or-create user by
   phone) + a clinic_membership in `invited`; the invitee accepts
   on the clinic switcher (OPR-02) → `active`. Removal is Category C
   for a doctor with future bookings: the owner must resolve them
   (reassign to a substitute OR cancel-with-rebook-links) first.
   ============================================================ */

// Roles assignable via invite — never owner (ownership transfer is a separate
// Settings hot action) and never a non-existent role.
const INVITABLE_ROLES = ["manager", "reception", "doctor"] as const;
export type InvitableRole = (typeof INVITABLE_ROLES)[number];
// Active (non-terminal) appointment states — mirrors migration 0009's exclusion set.
const DEAD_STATES = ["CancelledByPatient", "CancelledByClinic", "NoShow", "Rescheduled"];

function requestId(): string {
  return getRequestContext()?.requestId ?? "system";
}

export interface TeamMember {
  membershipId: string;
  userId: string;
  displayName: string;
  phoneE164: string | null;
  roleKey: string;
  status: string;
  isSelf: boolean;
  doctorId: string | null;
}

export interface InviteInput {
  name: string;
  phoneE164: string;
  roleKey: InvitableRole;
}

export type RemoveResolution =
  | { mode: "reassign"; substituteDoctorId: string }
  | { mode: "cancel" }
  | undefined;

/** TM-01 roster — owner + manager (team.view). */
export async function listTeam(db: Db, userId: string, clinicId: string): Promise<TeamMember[]> {
  return withPermission(db, userId, clinicId, "team.view", async (tx) => {
    const rows = await tx
      .select({
        membershipId: clinicMemberships.id,
        userId: clinicMemberships.userId,
        displayName: users.displayName,
        roleKey: clinicMemberships.roleKey,
        status: clinicMemberships.status,
        phoneE164: userPhones.phoneE164,
        doctorId: doctors.id,
      })
      .from(clinicMemberships)
      .innerJoin(users, eq(users.id, clinicMemberships.userId))
      .leftJoin(userPhones, and(eq(userPhones.userId, users.id), eq(userPhones.isPrimary, true)))
      .leftJoin(doctors, and(eq(doctors.userId, users.id), eq(doctors.tenantId, clinicId)))
      .where(ne(clinicMemberships.status, "disabled"))
      .orderBy(clinicMemberships.createdAt);

    return rows.map((r) => ({
      membershipId: r.membershipId,
      userId: r.userId,
      displayName: r.displayName,
      phoneE164: r.phoneE164 ?? null,
      roleKey: r.roleKey,
      status: r.status,
      isSelf: r.userId === userId,
      doctorId: r.doctorId ?? null,
    }));
  });
}

/** TM-01 invite — owner only (team.manage). Creates a loginable account +
 *  membership in `invited`; the invitee accepts on OPR-02. */
export async function inviteMember(db: Db, userId: string, clinicId: string, input: InviteInput): Promise<TeamMember> {
  if (!INVITABLE_ROLES.includes(input.roleKey)) {
    throw new ApiError(400, "bad_request", "You can invite a manager, reception, or doctor — not an owner.", [{ field: "role_key", reason: "not_invitable" }]);
  }

  return withPermission(db, userId, clinicId, "team.manage", async (tx) => {
    const invitee = await ensureUserByPhoneInTransaction(tx, input.phoneE164, input.name.trim() || input.phoneE164);

    // Already a live member of this clinic? (unique tenant+user). A disabled
    // membership is re-invited (flip back to invited); active/invited → 409.
    const existing = await tx
      .select({ id: clinicMemberships.id, status: clinicMemberships.status })
      .from(clinicMemberships)
      .where(and(eq(clinicMemberships.tenantId, clinicId), eq(clinicMemberships.userId, invitee.id)))
      .limit(1);
    const prior = existing[0];

    let membershipId: string;
    if (prior && prior.status !== "disabled") {
      throw new ApiError(409, "conflict", "That phone is already on this clinic's team.", [{ field: "phone", reason: "already_member" }]);
    } else if (prior) {
      await tx.update(clinicMemberships).set({ roleKey: input.roleKey, status: "invited", updatedAt: new Date() }).where(eq(clinicMemberships.id, prior.id));
      membershipId = prior.id;
    } else {
      const inserted = await tx
        .insert(clinicMemberships)
        .values({ tenantId: clinicId, userId: invitee.id, roleKey: input.roleKey, status: "invited" })
        .returning({ id: clinicMemberships.id });
      membershipId = inserted[0]!.id;
    }

    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "team.invite",
      targetType: "clinic_membership",
      targetId: membershipId,
      requestId: requestId(),
      metadata: { roleKey: input.roleKey, inviteeUserId: invitee.id, channel: "whatsapp_team" },
    });

    // Outbound WhatsApp invite (real send through the provider layer). No-token deep
    // link to the operator clinic switcher; the invitee logs in with phone+OTP and
    // accepts the pending-invitation card (OPR-02). Scoped to the inviting clinic for
    // audit/credit; gated by the WhatsApp-automation paywall (on Free it is skipped —
    // login stays the universal fallback). Reaches here on a fresh invite or a
    // re-invite of a previously-disabled member; an already-live member 409s above,
    // so there is no duplicate send.
    const clinicRow = await tx.select({ packageKey: tenants.packageKey }).from(tenants).where(eq(tenants.id, clinicId)).limit(1);
    const entitlements = resolveEntitlements(clinicRow[0]?.packageKey ?? "free");
    const inviteMessage = await recordTeamMessage(tx, {
      tenantId: clinicId,
      recipientPhone: input.phoneE164,
      templateKey: "team_invite",
      automationEnabled: entitlements.features.whatsappAutomation,
      payload: { inviteeName: input.name.trim() || input.phoneE164, roleKey: input.roleKey },
    });
    await enqueue(queues.notificationsWhatsapp, { tenantId: clinicId, messageId: inviteMessage.id });

    const doctorRow = await tx
      .select({ id: doctors.id })
      .from(doctors)
      .where(and(eq(doctors.userId, invitee.id), eq(doctors.tenantId, clinicId)))
      .limit(1);

    return {
      membershipId,
      userId: invitee.id,
      displayName: invitee.displayName,
      phoneE164: input.phoneE164,
      roleKey: input.roleKey,
      status: "invited",
      isSelf: invitee.id === userId,
      doctorId: doctorRow[0]?.id ?? null,
    };
  });
}

/** OPR-02 accept — the invitee activates their own pending membership.
 *  Runs in the invitee's user context (no clinic perm needed; you can only
 *  accept your own invite). */
export async function acceptInvite(db: Db, userId: string, membershipId: string): Promise<{ clinicId: string; roleKey: string }> {
  return runWithUser(db, userId, async (tx) => {
    const rows = await tx
      .select({ id: clinicMemberships.id, tenantId: clinicMemberships.tenantId, roleKey: clinicMemberships.roleKey, status: clinicMemberships.status, userId: clinicMemberships.userId })
      .from(clinicMemberships)
      .where(eq(clinicMemberships.id, membershipId))
      .limit(1);
    const membership = rows[0];
    // The user-context RLS policy only exposes the caller's own memberships, so a
    // foreign / unknown id reads as not-found (never confirm another clinic).
    if (!membership || membership.userId !== userId) {
      throw new ApiError(404, "not_found", "Invite not found");
    }
    if (membership.status === "active") {
      return { clinicId: membership.tenantId, roleKey: membership.roleKey };
    }
    if (membership.status !== "invited") {
      throw new ApiError(409, "conflict", "This invite can no longer be accepted.");
    }
    // Ownership is verified above under user-context. Switch on the tenant
    // context too (policies are permissive/OR'd) so the membership UPDATE and
    // the tenant-scoped audit row both satisfy RLS in this one transaction.
    await tx.execute(sql`select set_config('app.tenant_id', ${membership.tenantId}, true)`);
    await tx.update(clinicMemberships).set({ status: "active", updatedAt: new Date() }).where(eq(clinicMemberships.id, membershipId));
    await writeAuditLog(tx, {
      tenantId: membership.tenantId,
      actorUserId: userId,
      action: "team.invite.accept",
      targetType: "clinic_membership",
      targetId: membershipId,
      requestId: requestId(),
      metadata: { roleKey: membership.roleKey },
    });
    return { clinicId: membership.tenantId, roleKey: membership.roleKey };
  });
}

/** List the caller's own pending invites (OPR-02 cards). User-context read. */
export async function listMyPendingInvites(db: Db, userId: string) {
  return runWithUser(db, userId, async (tx) => {
    return tx
      .select({ membershipId: clinicMemberships.id, tenantId: clinicMemberships.tenantId, roleKey: clinicMemberships.roleKey })
      .from(clinicMemberships)
      .where(and(eq(clinicMemberships.userId, userId), eq(clinicMemberships.status, "invited")));
  });
}

/** TM-01 change role — owner only. Can't touch the owner row or your own. */
export async function changeMemberRole(db: Db, userId: string, clinicId: string, membershipId: string, roleKey: InvitableRole): Promise<TeamMember> {
  if (!INVITABLE_ROLES.includes(roleKey)) {
    throw new ApiError(400, "bad_request", "Pick manager, reception, or doctor.", [{ field: "role_key", reason: "not_assignable" }]);
  }
  return withPermission(db, userId, clinicId, "team.manage", async (tx) => {
    const membership = await loadMembership(tx, clinicId, membershipId);
    if (membership.roleKey === "owner") {
      throw new ApiError(403, "forbidden", "The owner role is changed only through ownership transfer.");
    }
    if (membership.userId === userId) {
      throw new ApiError(400, "bad_request", "You can't change your own role.");
    }
    const before = membership.roleKey;
    await tx.update(clinicMemberships).set({ roleKey, updatedAt: new Date() }).where(eq(clinicMemberships.id, membershipId));
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "team.role_change",
      targetType: "clinic_membership",
      targetId: membershipId,
      requestId: requestId(),
      metadata: { before, after: roleKey, targetUserId: membership.userId },
    });
    return memberRow(tx, clinicId, membershipId, userId);
  });
}

export type RemoveResult =
  | { status: "removed"; membershipId: string; resolved: { reassigned: number; cancelled: number } }
  | { status: "needs_resolution"; membershipId: string; doctorId: string; futureBookings: number };

/** TM-01 remove — owner only. Soft-disables the membership (audit preserved).
 *  Category C: a doctor with future bookings must be resolved first
 *  (M-LEAVE-DR: reassign to a substitute OR cancel-with-rebook-links). */
export async function removeMember(db: Db, userId: string, clinicId: string, membershipId: string, resolution: RemoveResolution): Promise<RemoveResult> {
  return withPermission(db, userId, clinicId, "team.manage", async (tx) => {
    const membership = await loadMembership(tx, clinicId, membershipId);
    if (membership.roleKey === "owner") {
      throw new ApiError(403, "forbidden", "The owner can't be removed — transfer ownership first.");
    }
    if (membership.userId === userId) {
      throw new ApiError(400, "bad_request", "You can't remove yourself.");
    }

    const resolved = { reassigned: 0, cancelled: 0 };

    // Find this member's doctor profile in the clinic (if any) + its future,
    // still-live bookings — the Category C gate.
    const doctorRow = await tx
      .select({ id: doctors.id })
      .from(doctors)
      .where(and(eq(doctors.userId, membership.userId), eq(doctors.tenantId, clinicId)))
      .limit(1);
    const doctorId = doctorRow[0]?.id ?? null;

    if (doctorId) {
      const future = await tx
        .select({ id: appointments.id, branchId: appointments.branchId, startsAt: appointments.startsAt, endsAt: appointments.endsAt, state: appointments.state })
        .from(appointments)
        .where(and(eq(appointments.doctorId, doctorId), notInArray(appointments.state, DEAD_STATES), gte(appointments.startsAt, sql`now()`)))
        .orderBy(appointments.startsAt);

      if (future.length > 0) {
        if (!resolution) {
          // PREVENT — tell the caller what's blocking; they pick a resolution.
          return { status: "needs_resolution", membershipId, doctorId, futureBookings: future.length };
        }
        if (resolution.mode === "reassign") {
          if (resolution.substituteDoctorId === doctorId) {
            throw new ApiError(422, "validation_error", "Pick a different substitute doctor.", [{ field: "substitute_doctor_id", reason: "same_doctor" }]);
          }
          await loadActiveDoctorInTenant(tx, clinicId, resolution.substituteDoctorId);
          for (const appt of future) {
            await reassignInTx(tx, clinicId, userId, appt, resolution.substituteDoctorId);
            resolved.reassigned += 1;
          }
        } else {
          for (const appt of future) {
            const out = await cancelAppointmentInTx(tx, clinicId, userId, appt.id, {
              notify: true,
              reason: "doctor_departure",
              auditAction: "booking.cancel.doctor_departure",
              auditMetadata: { doctorId, membershipId },
            });
            if (out.cancelled) resolved.cancelled += 1;
          }
        }
      }
    }

    await tx.update(clinicMemberships).set({ status: "disabled", updatedAt: new Date() }).where(eq(clinicMemberships.id, membershipId));
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "team.remove",
      targetType: "clinic_membership",
      targetId: membershipId,
      requestId: requestId(),
      metadata: { roleKey: membership.roleKey, targetUserId: membership.userId, doctorId, resolution: resolution?.mode ?? "none", ...resolved },
    });

    return { status: "removed", membershipId, resolved };
  });
}

export type LeaveResult = { status: "left" } | { status: "needs_owner_resolution"; futureBookings: number };

/** SET-05 leave-clinic — the member removes THEIR OWN membership. The owner
 *  can't leave (transfer ownership first). A doctor with future bookings is
 *  blocked: per the M-LEAVE-DR law the OWNER resolves those first (the leaver
 *  has no money power to cancel/reassign them). Runs in the caller's user
 *  context (you can only leave your own membership). */
export async function leaveClinic(db: Db, userId: string, clinicId: string): Promise<LeaveResult> {
  return runWithUser(db, userId, async (tx) => {
    const rows = await tx
      .select({ id: clinicMemberships.id, roleKey: clinicMemberships.roleKey, status: clinicMemberships.status })
      .from(clinicMemberships)
      .where(and(eq(clinicMemberships.tenantId, clinicId), eq(clinicMemberships.userId, userId), eq(clinicMemberships.status, "active")))
      .limit(1);
    const membership = rows[0];
    // The user-context policy only exposes your own memberships → a clinic you
    // don't belong to reads as not-found (never confirm another tenant).
    if (!membership) {
      throw new ApiError(404, "not_found", "Clinic not found");
    }
    if (membership.roleKey === "owner") {
      throw new ApiError(403, "forbidden", "The owner can't leave — transfer ownership first.");
    }

    // Tenant context (permissive/OR'd policies) so the tenant-scoped reads, the
    // membership UPDATE, and the audit row all satisfy RLS in this one tx.
    await tx.execute(sql`select set_config('app.tenant_id', ${clinicId}, true)`);

    const doctorRow = await tx
      .select({ id: doctors.id })
      .from(doctors)
      .where(and(eq(doctors.userId, userId), eq(doctors.tenantId, clinicId)))
      .limit(1);
    const doctorId = doctorRow[0]?.id ?? null;
    if (doctorId) {
      const future = await tx
        .select({ id: appointments.id })
        .from(appointments)
        .where(and(eq(appointments.doctorId, doctorId), notInArray(appointments.state, DEAD_STATES), gte(appointments.startsAt, sql`now()`)));
      if (future.length > 0) {
        // PREVENT — the owner must resolve these (M-LEAVE-DR) before you can go.
        return { status: "needs_owner_resolution", futureBookings: future.length };
      }
    }

    await tx.update(clinicMemberships).set({ status: "disabled", updatedAt: new Date() }).where(eq(clinicMemberships.id, membership.id));
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "team.leave",
      targetType: "clinic_membership",
      targetId: membership.id,
      requestId: requestId(),
      metadata: { roleKey: membership.roleKey, doctorId, self: true },
    });

    return { status: "left" };
  });
}

// ---- internals -------------------------------------------------------------

async function loadMembership(tx: DbTransaction, clinicId: string, membershipId: string) {
  const rows = await tx
    .select({ id: clinicMemberships.id, userId: clinicMemberships.userId, roleKey: clinicMemberships.roleKey, status: clinicMemberships.status })
    .from(clinicMemberships)
    .where(and(eq(clinicMemberships.id, membershipId), eq(clinicMemberships.tenantId, clinicId)))
    .limit(1);
  const membership = rows[0];
  if (!membership) {
    throw new ApiError(404, "not_found", "Team member not found");
  }
  return membership;
}

async function memberRow(tx: DbTransaction, clinicId: string, membershipId: string, callerUserId: string): Promise<TeamMember> {
  const rows = await tx
    .select({
      membershipId: clinicMemberships.id,
      userId: clinicMemberships.userId,
      displayName: users.displayName,
      roleKey: clinicMemberships.roleKey,
      status: clinicMemberships.status,
      phoneE164: userPhones.phoneE164,
      doctorId: doctors.id,
    })
    .from(clinicMemberships)
    .innerJoin(users, eq(users.id, clinicMemberships.userId))
    .leftJoin(userPhones, and(eq(userPhones.userId, users.id), eq(userPhones.isPrimary, true)))
    .leftJoin(doctors, and(eq(doctors.userId, users.id), eq(doctors.tenantId, clinicId)))
    .where(eq(clinicMemberships.id, membershipId))
    .limit(1);
  const r = rows[0]!;
  return {
    membershipId: r.membershipId,
    userId: r.userId,
    displayName: r.displayName,
    phoneE164: r.phoneE164 ?? null,
    roleKey: r.roleKey,
    status: r.status,
    isSelf: r.userId === callerUserId,
    doctorId: r.doctorId ?? null,
  };
}

async function loadActiveDoctorInTenant(tx: DbTransaction, clinicId: string, doctorId: string) {
  const rows = await tx
    .select({ id: doctors.id })
    .from(doctors)
    .where(and(eq(doctors.id, doctorId), eq(doctors.tenantId, clinicId), eq(doctors.status, "active")))
    .limit(1);
  if (rows.length === 0) {
    throw new ApiError(404, "not_found", "Substitute doctor not found");
  }
}

// In-transaction reassign (the atomic core of bookings.reassignBooking) so the
// whole departure resolves in one transaction with the membership disable.
async function reassignInTx(
  tx: DbTransaction,
  clinicId: string,
  actorUserId: string,
  appt: { id: string; branchId: string; startsAt: Date; endsAt: Date; state: string },
  newDoctorId: string,
) {
  const conflict = await tx
    .select({ id: appointments.id })
    .from(appointments)
    .where(
      and(
        eq(appointments.doctorId, newDoctorId),
        eq(appointments.branchId, appt.branchId),
        notInArray(appointments.state, DEAD_STATES),
        sql`tstzrange(${appointments.startsAt}, ${appointments.endsAt}) && tstzrange(${appt.startsAt.toISOString()}::timestamptz, ${appt.endsAt.toISOString()}::timestamptz)`,
      ),
    )
    .limit(1);
  if (conflict.length > 0) {
    throw new ApiError(409, "conflict", "The substitute is already booked at one of these times — pick another or cancel instead.", [{ field: "substitute_doctor_id", reason: "slot_taken" }]);
  }
  await tx.update(appointments).set({ doctorId: newDoctorId, updatedAt: new Date() }).where(eq(appointments.id, appt.id));
  await tx.insert(appointmentStateEvents).values({
    tenantId: clinicId,
    appointmentId: appt.id,
    fromState: appt.state,
    toState: appt.state,
    actorUserId,
    reason: "doctor_departure_reassign",
    metadata: { toDoctorId: newDoctorId },
  });
}
