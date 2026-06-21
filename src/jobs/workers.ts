import { and, eq, isNull, sql } from "drizzle-orm";
import type PgBoss from "pg-boss";

import { debitForSend } from "../billing/credits.js";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import { appointmentHolds, notificationMessages, whatsappLedger } from "../db/schema.js";
import { runWithTenant } from "../db/tenant.js";
import { closeStaleSession } from "../sessions/service.js";
import { expireOffer, offerNextForFreedSlot, type FreedSlotPayload } from "../waitlist/offer.js";
import { queues } from "./queues.js";

/**
 * Flow 3 background workers. Each job payload carries its tenant_id so the
 * handler can set app.tenant_id and operate under correct RLS (a cross-tenant
 * sweep would be blocked by FORCE RLS). pg-boss v10 delivers a batch array to
 * the work handler.
 *
 * In scope for Flow 3:
 *   - holds.release-expired : flip released_at on an expired pencil hold so the
 *     slot returns to availability (correctness is already covered lazily; this
 *     keeps the audit trail honest and the active-slot unique index clean).
 *   - notifications.whatsapp : render + simulate delivery into whatsapp_ledger.
 *
 * Deferred to Flow 4 (owns waitlist_offers + the /w/[token] claim flow):
 *   waitlist.offer-next / waitlist.expire-offer.
 */

export async function registerBookingWorkers(boss: PgBoss, db: Db, env: Env) {
  await boss.createQueue(queues.holdsReleaseExpired);
  await boss.createQueue(queues.notificationsWhatsapp);
  await boss.createQueue(queues.waitlistOfferNext);
  await boss.createQueue(queues.waitlistExpireOffer);

  await boss.work<HoldReleasePayload>(queues.holdsReleaseExpired, async (jobs) => {
    for (const job of jobs) {
      await releaseExpiredHold(db, job.data.tenantId, job.data.holdId);
    }
  });

  await boss.work<NotificationPayload>(queues.notificationsWhatsapp, async (jobs) => {
    for (const job of jobs) {
      await simulateSend(db, job.data.tenantId, job.data.messageId);
    }
  });

  // Flow 4: a freed slot (cancel/reschedule) rolls forward to the next FIFO
  // waiter; an unclaimed offer expires after 30 minutes and re-offers.
  await boss.work<FreedSlotPayload>(queues.waitlistOfferNext, async (jobs) => {
    for (const job of jobs) {
      await offerNextForFreedSlot(db, env, job.data);
    }
  });

  await boss.work<ExpireOfferPayload>(queues.waitlistExpireOffer, async (jobs) => {
    for (const job of jobs) {
      await expireOffer(db, env, job.data.tenantId, job.data.offerId);
    }
  });
}

type HoldReleasePayload = { tenantId: string; holdId: string };
type NotificationPayload = { tenantId: string; messageId: string };
type ExpireOfferPayload = { tenantId: string; offerId: string };

/**
 * Flow 5 session worker. A per-session delayed job (enqueued at Start Clinic with
 * a 12h delay) force-closes a session left running past the hard cap. The handler
 * re-checks state, so a job that fires after a manual close is a safe no-op.
 */
export async function registerSessionWorkers(boss: PgBoss, db: Db, _env: Env) {
  await boss.createQueue(queues.sessionsAutoClose);

  await boss.work<SessionAutoClosePayload>(queues.sessionsAutoClose, async (jobs) => {
    for (const job of jobs) {
      await closeStaleSession(db, job.data.tenantId, job.data.sessionDoctorId);
    }
  });
}

type SessionAutoClosePayload = { tenantId: string; sessionDoctorId: string };

async function releaseExpiredHold(db: Db, tenantId: string, holdId: string) {
  await runWithTenant(db, tenantId, async (tx) => {
    await tx
      .update(appointmentHolds)
      .set({ releasedAt: new Date() })
      .where(
        and(
          eq(appointmentHolds.id, holdId),
          isNull(appointmentHolds.releasedAt),
          sql`${appointmentHolds.expiresAt} <= now()`,
        ),
      );
  });
}

async function simulateSend(db: Db, tenantId: string, messageId: string) {
  await runWithTenant(db, tenantId, async (tx) => {
    const rows = await tx
      .select()
      .from(notificationMessages)
      .where(and(eq(notificationMessages.id, messageId), eq(notificationMessages.status, "queued")))
      .limit(1);
    const message = rows[0];

    if (!message) {
      return; // already sent / rolled back / skipped — idempotent no-op
    }

    await tx.insert(whatsappLedger).values({
      tenantId,
      notificationMessageId: message.id,
      recipientPhone: message.recipientPhone,
      body: renderBody(message.templateKey),
      status: "simulated",
      providerPayload: { simulated: true, templateKey: message.templateKey },
    });

    await tx
      .update(notificationMessages)
      .set({ status: "sent", sentAt: new Date() })
      .where(eq(notificationMessages.id, message.id));

    // Flow 9: a paid (weight > 0) send debits the clinic's credit wallet. OTP
    // (weight 0) is free and never debits. Delivery is still simulated; only the
    // credit accounting is real. Floor enforcement (blocking past the −25%
    // overdraft floor) is deferred to the real-send hardening pass.
    if (message.creditCost > 0) {
      await debitForSend(tx, tenantId, { messageId: message.id, cost: message.creditCost });
    }
  });
}

function renderBody(templateKey: string) {
  switch (templateKey) {
    case "booking_otp":
      return "Your 3yadti verification code is on its way.";
    case "booking_confirmation":
      return "Your appointment is confirmed. Tap your manage link for details.";
    case "appointment_cancelled":
      return "Your appointment was cancelled. You can book again any time.";
    case "appointment_rescheduled":
      return "Your appointment was moved. Tap your manage link for the new time.";
    case "appointment_delayed":
      return "Your doctor is running late. Tap your manage link for the latest estimate.";
    case "review_thanks":
      return "Thanks for reviewing your visit.";
    case "waitlist_offer":
      return "A slot just opened up. Tap to claim it before it expires.";
    default:
      return `[${templateKey}]`;
  }
}
