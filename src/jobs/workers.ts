import { and, eq, isNull, sql } from "drizzle-orm";
import type PgBoss from "pg-boss";

import type { Db } from "../db/client.js";
import { appointmentHolds, notificationMessages, whatsappLedger } from "../db/schema.js";
import { runWithTenant } from "../db/tenant.js";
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

export async function registerBookingWorkers(boss: PgBoss, db: Db) {
  await boss.createQueue(queues.holdsReleaseExpired);
  await boss.createQueue(queues.notificationsWhatsapp);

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
}

type HoldReleasePayload = { tenantId: string; holdId: string };
type NotificationPayload = { tenantId: string; messageId: string };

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
  });
}

function renderBody(templateKey: string) {
  switch (templateKey) {
    case "booking_otp":
      return "Your 3yadti verification code is on its way.";
    case "booking_confirmation":
      return "Your appointment is confirmed. Tap your manage link for details.";
    default:
      return `[${templateKey}]`;
  }
}
