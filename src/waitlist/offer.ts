import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { resolveEntitlements } from "../billing/entitlements.js";
import {
  appointmentHolds,
  appointmentManageTokens,
  appointmentStateEvents,
  appointments,
  branches,
  doctors,
  patientAppointmentSlots,
  services,
  tenants,
  waitlistEntries,
  waitlistOffers,
} from "../db/schema.js";
import { type DbTransaction, runWithTenant } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";
import { enqueue } from "../jobs/scheduler.js";
import { queues } from "../jobs/queues.js";
import { recordPatientMessage } from "../notifications/service.js";
import { isSlotConflict, loadActiveServiceDuration, nextTicketNumber, resolvePriceEgp } from "../booking/service.js";
import { generateOpaqueToken, hashOpaqueToken } from "../booking/tokens.js";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";

const OFFER_TTL_MINUTES = 30; // waitlist offer expiry (00_IMPLEMENTATION_PLAN Flow 4)
const MANAGE_TOKEN_DAYS = 30;

export type FreedSlotPayload = {
  tenantId: string;
  doctorId: string;
  branchId: string;
  serviceId: string | null;
  startsAt: string;
  endsAt: string;
};

/* ------------------------------- worker logic ------------------------------ */

/** A slot just freed (cancel/reschedule) — offer it to the next FIFO waiter. */
export async function offerNextForFreedSlot(db: Db, env: Env, payload: FreedSlotPayload) {
  const startsAt = new Date(payload.startsAt);

  await runWithTenant(db, payload.tenantId, async (tx) => {
    const tenant = await tenantRow(tx, payload.tenantId);
    const preferredDate = await localDate(tx, startsAt, tenant.timezone);

    const entryRows = await tx
      .select()
      .from(waitlistEntries)
      .where(
        and(
          eq(waitlistEntries.doctorId, payload.doctorId),
          eq(waitlistEntries.preferredDate, preferredDate),
          eq(waitlistEntries.status, "active"),
        ),
      )
      .orderBy(asc(waitlistEntries.joinedAt))
      .limit(1);
    const entry = entryRows[0];
    if (!entry) {
      return; // nobody waiting for this doctor/day
    }

    const serviceId = entry.serviceId ?? payload.serviceId;
    if (!serviceId) {
      return;
    }
    const duration = await loadActiveServiceDuration(tx, serviceId);
    const endsAt = new Date(startsAt.getTime() + duration * 60_000);
    const expiresAt = new Date(Date.now() + OFFER_TTL_MINUTES * 60_000);

    // Hold the freed slot for the offer. If it was re-taken, the EXCLUDE guard
    // rejects (23P01) and we simply make no offer.
    let holdId: string;
    try {
      const inserted = await tx
        .insert(appointmentHolds)
        .values({
          tenantId: payload.tenantId,
          doctorId: payload.doctorId,
          branchId: payload.branchId,
          serviceId,
          holdType: "waitlist_offer",
          startsAt,
          endsAt,
          expiresAt,
        })
        .returning({ id: appointmentHolds.id });
      holdId = inserted[0]!.id;
    } catch (error) {
      if (isSlotConflict(error)) {
        return;
      }
      throw error;
    }

    const token = generateOpaqueToken(env.JWT_SECRET);
    const offerRows = await tx
      .insert(waitlistOffers)
      .values({
        tenantId: payload.tenantId,
        waitlistEntryId: entry.id,
        appointmentHoldId: holdId,
        tokenHash: token.hash,
        status: "pending",
        expiresAt,
      })
      .returning({ id: waitlistOffers.id });
    const offerId = offerRows[0]!.id;

    await tx.update(waitlistEntries).set({ status: "offered" }).where(eq(waitlistEntries.id, entry.id));

    const phone = await primaryPhone(tx, entry.patientId);
    if (phone) {
      const entitlements = resolveEntitlements(tenant.packageKey);
      const message = await recordPatientMessage(tx, {
        tenantId: payload.tenantId,
        patientId: entry.patientId,
        recipientPhone: phone,
        templateKey: "waitlist_offer",
        category: "service",
        automationEnabled: entitlements.features.whatsappAutomation,
        payload: { offerToken: token.raw, expiresAt: expiresAt.toISOString() },
      });
      await enqueue(queues.notificationsWhatsapp, { tenantId: payload.tenantId, messageId: message.id });
    }

    await enqueue(queues.waitlistExpireOffer, { tenantId: payload.tenantId, offerId }, { startAfterSeconds: OFFER_TTL_MINUTES * 60 });
  });
}

/** A pending offer's 30-minute window elapsed — release it and roll forward. */
export async function expireOffer(db: Db, env: Env, tenantId: string, offerId: string) {
  const freed = await runWithTenant(db, tenantId, async (tx) => {
    const rows = await tx.select().from(waitlistOffers).where(eq(waitlistOffers.id, offerId)).limit(1);
    const offer = rows[0];
    if (!offer || offer.status !== "pending" || offer.expiresAt > new Date()) {
      return null; // already claimed / declined / not yet due
    }

    await tx.update(waitlistOffers).set({ status: "expired" }).where(eq(waitlistOffers.id, offerId));

    const hold = await releaseOfferHold(tx, offer.appointmentHoldId);

    // Move the un-claiming entry to the back of the queue and reactivate it, so
    // the next FIFO waiter is offered the slot (no infinite re-offer loop).
    await tx
      .update(waitlistEntries)
      .set({ status: "active", joinedAt: new Date() })
      .where(eq(waitlistEntries.id, offer.waitlistEntryId));

    return hold;
  });

  if (freed) {
    await offerNextForFreedSlot(db, env, freed);
  }
}

/* -------------------------------- patient API ------------------------------- */

export async function getWaitlistOffer(db: Db, env: Env, rawToken: string) {
  const { tenantId, offerId } = await resolveOfferToken(db, env, rawToken);

  return runWithTenant(db, tenantId, async (tx) => {
    const offer = await loadOffer(tx, offerId);
    const hold = await holdRow(tx, offer.appointmentHoldId);
    const names = hold ? await slotNames(tx, hold.doctorId, hold.branchId, hold.serviceId) : null;
    const expired = offer.status !== "pending" || offer.expiresAt <= new Date();

    return {
      offer_id: offer.id,
      status: expired && offer.status === "pending" ? "expired" : offer.status,
      expires_at: offer.expiresAt.toISOString(),
      seconds_left: Math.max(0, Math.floor((offer.expiresAt.getTime() - Date.now()) / 1000)),
      doctor: { name: names?.doctor ?? "" },
      service: { name: names?.service ?? null },
      branch: { name: names?.branch ?? null },
      starts_at: hold ? hold.startsAt.toISOString() : null,
      ends_at: hold ? hold.endsAt.toISOString() : null,
    };
  });
}

export async function claimWaitlistOffer(db: Db, env: Env, rawToken: string) {
  const { tenantId, offerId } = await resolveOfferToken(db, env, rawToken);

  return runWithTenant(db, tenantId, async (tx) => {
    const offer = await loadOffer(tx, offerId);
    if (offer.status !== "pending" || offer.expiresAt <= new Date()) {
      throw new ApiError(409, "conflict", "This offer has expired.", [{ field: "offer", reason: "expired" }]);
    }
    const hold = await holdRow(tx, offer.appointmentHoldId);
    if (!hold || hold.releasedAt) {
      throw new ApiError(409, "conflict", "This offer is no longer available.", [{ field: "offer", reason: "unavailable" }]);
    }
    const entryRows = await tx.select().from(waitlistEntries).where(eq(waitlistEntries.id, offer.waitlistEntryId)).limit(1);
    const entry = entryRows[0];
    if (!entry) {
      throw new ApiError(409, "conflict", "Waiting-list entry not found");
    }
    const tenant = await tenantRow(tx, tenantId);

    const ticketNumber = await nextTicketNumber(tx, hold.branchId, hold.startsAt, tenant.timezone);
    const priceSnapshotEgp = hold.serviceId ? await resolvePriceEgp(tx, hold.doctorId, hold.serviceId) : null;

    let appointmentId: string;
    try {
      const inserted = await tx
        .insert(appointments)
        .values({
          tenantId,
          branchId: hold.branchId,
          doctorId: hold.doctorId,
          serviceId: hold.serviceId ?? entry.serviceId!,
          patientId: entry.patientId,
          guardianUserId: entry.guardianUserId,
          source: "waitlist_claim",
          state: "Confirmed",
          startsAt: hold.startsAt,
          endsAt: hold.endsAt,
          ticketNumber,
          priceSnapshotEgp,
        })
        .returning({ id: appointments.id });
      appointmentId = inserted[0]!.id;
    } catch (error) {
      if (isSlotConflict(error)) {
        throw new ApiError(409, "conflict", "That time was just taken", [{ field: "starts_at", reason: "slot_taken" }]);
      }
      throw error;
    }

    await tx.insert(appointmentStateEvents).values({ tenantId, appointmentId, fromState: null, toState: "Confirmed", reason: "waitlist_claim" });
    await tx.insert(patientAppointmentSlots).values({ appointmentId, patientId: entry.patientId, startsAt: hold.startsAt, endsAt: hold.endsAt, status: "active" });
    await tx.update(appointmentHolds).set({ releasedAt: new Date() }).where(eq(appointmentHolds.id, hold.id));

    const manageToken = generateOpaqueToken(env.JWT_SECRET);
    await tx.insert(appointmentManageTokens).values({
      tenantId,
      appointmentId,
      tokenHash: manageToken.hash,
      expiresAt: new Date(hold.endsAt.getTime() + MANAGE_TOKEN_DAYS * 24 * 60 * 60_000),
    });

    await tx.update(waitlistOffers).set({ status: "claimed", claimedAt: new Date() }).where(eq(waitlistOffers.id, offerId));
    await tx.update(waitlistEntries).set({ status: "booked" }).where(eq(waitlistEntries.id, entry.id));

    const phone = await primaryPhone(tx, entry.patientId);
    if (phone) {
      const entitlements = resolveEntitlements(tenant.packageKey);
      const message = await recordPatientMessage(tx, {
        tenantId,
        appointmentId,
        patientId: entry.patientId,
        recipientPhone: phone,
        templateKey: "booking_confirmation",
        category: "service",
        automationEnabled: entitlements.features.whatsappAutomation,
        payload: { manageToken: manageToken.raw, ticketNumber },
      });
      await enqueue(queues.notificationsWhatsapp, { tenantId, messageId: message.id });
    }

    return {
      appointment_id: appointmentId,
      manage_token: manageToken.raw,
      ticket_number: ticketNumber,
      starts_at: hold.startsAt.toISOString(),
      ends_at: hold.endsAt.toISOString(),
    };
  });
}

export async function declineWaitlistOffer(db: Db, env: Env, rawToken: string) {
  const { tenantId, offerId } = await resolveOfferToken(db, env, rawToken);

  const freed = await runWithTenant(db, tenantId, async (tx) => {
    const offer = await loadOffer(tx, offerId);
    if (offer.status !== "pending") {
      return null;
    }
    await tx.update(waitlistOffers).set({ status: "declined" }).where(eq(waitlistOffers.id, offerId));
    // "Leave the waiting list" — remove the entry.
    await tx.update(waitlistEntries).set({ status: "removed", leftAt: new Date() }).where(eq(waitlistEntries.id, offer.waitlistEntryId));
    return releaseOfferHold(tx, offer.appointmentHoldId);
  });

  if (freed) {
    await offerNextForFreedSlot(db, env, freed);
  }
  return { status: "declined" as const };
}

/* --------------------------------- helpers --------------------------------- */

async function resolveOfferToken(db: Db, env: Env, rawToken: string): Promise<{ tenantId: string; offerId: string }> {
  const hash = hashOpaqueToken(env.JWT_SECRET, rawToken);
  const result = await db.execute(sql`SELECT tenant_id, offer_id FROM fn_resolve_waitlist_offer_token(${hash})`);
  const row = (result as unknown as { rows: Array<{ tenant_id: string; offer_id: string }> }).rows[0];
  if (!row) {
    throw new ApiError(404, "not_found", "This offer link is invalid or has expired.");
  }
  return { tenantId: row.tenant_id, offerId: row.offer_id };
}

async function loadOffer(tx: DbTransaction, offerId: string) {
  const rows = await tx.select().from(waitlistOffers).where(eq(waitlistOffers.id, offerId)).limit(1);
  const offer = rows[0];
  if (!offer) {
    throw new ApiError(404, "not_found", "Offer not found");
  }
  return offer;
}

async function holdRow(tx: DbTransaction, holdId: string | null) {
  if (!holdId) {
    return null;
  }
  const rows = await tx.select().from(appointmentHolds).where(eq(appointmentHolds.id, holdId)).limit(1);
  return rows[0] ?? null;
}

async function releaseOfferHold(tx: DbTransaction, holdId: string | null): Promise<FreedSlotPayload | null> {
  if (!holdId) {
    return null;
  }
  const rows = await tx
    .update(appointmentHolds)
    .set({ releasedAt: new Date() })
    .where(and(eq(appointmentHolds.id, holdId), isNull(appointmentHolds.releasedAt)))
    .returning({ tenantId: appointmentHolds.tenantId, doctorId: appointmentHolds.doctorId, branchId: appointmentHolds.branchId, serviceId: appointmentHolds.serviceId, startsAt: appointmentHolds.startsAt, endsAt: appointmentHolds.endsAt });
  const hold = rows[0];
  if (!hold) {
    return null;
  }
  return {
    tenantId: hold.tenantId,
    doctorId: hold.doctorId,
    branchId: hold.branchId,
    serviceId: hold.serviceId,
    startsAt: hold.startsAt.toISOString(),
    endsAt: hold.endsAt.toISOString(),
  };
}

async function tenantRow(tx: DbTransaction, tenantId: string) {
  const rows = await tx.select({ timezone: tenants.timezone, packageKey: tenants.packageKey }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  return rows[0] ?? { timezone: "Africa/Cairo", packageKey: "free" };
}

async function localDate(tx: DbTransaction, instant: Date, timezone: string): Promise<string> {
  const result = await tx.execute(sql`SELECT (${instant.toISOString()}::timestamptz AT TIME ZONE ${timezone})::date::text AS d`);
  return (result as unknown as { rows: Array<{ d: string }> }).rows[0]!.d;
}

async function slotNames(tx: DbTransaction, doctorId: string, branchId: string, serviceId: string | null) {
  const [doctorRows, branchRows, serviceRows] = await Promise.all([
    tx.select({ name: doctors.displayName }).from(doctors).where(eq(doctors.id, doctorId)).limit(1),
    tx.select({ name: branches.name }).from(branches).where(eq(branches.id, branchId)).limit(1),
    serviceId ? tx.select({ name: services.name }).from(services).where(eq(services.id, serviceId)).limit(1) : Promise.resolve([]),
  ]);
  return { doctor: doctorRows[0]?.name ?? "", branch: branchRows[0]?.name ?? "", service: serviceRows[0]?.name ?? null };
}

async function primaryPhone(tx: DbTransaction, patientId: string): Promise<string | null> {
  const rows = await tx.execute(sql`SELECT phone_e164 FROM patient_phones WHERE patient_id = ${patientId}::uuid ORDER BY is_primary DESC LIMIT 1`);
  return (rows as unknown as { rows: Array<{ phone_e164: string }> }).rows[0]?.phone_e164 ?? null;
}
