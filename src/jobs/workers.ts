import { and, eq, isNull, sql } from "drizzle-orm";
import type PgBoss from "pg-boss";

import { debitForSend } from "../billing/credits.js";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import { appointmentHolds, notificationMessages, whatsappLedger } from "../db/schema.js";
import { runWithTenant } from "../db/tenant.js";
import { closeStaleSession } from "../sessions/service.js";
import { expireOffer, offerNextForFreedSlot, type FreedSlotPayload } from "../waitlist/offer.js";
import { createWhatsAppProvider } from "../whatsapp/factory.js";
import {
  ProviderRejectedError,
  ProviderUnavailableError,
  type OutboundMessage,
  type SendResult,
  type WhatsAppProvider,
} from "../whatsapp/provider.js";
import { describeForLog, redactProviderRaw } from "../whatsapp/redact.js";
import { buildOutboundMessage } from "../whatsapp/resolver.js";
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
 *   - notifications.whatsapp : resolve the notification intent → deliver through
 *     the configured WhatsApp provider (Slice 2) → persist whatsapp_ledger + debit.
 *
 * Deferred to Flow 4 (owns waitlist_offers + the /w/[token] claim flow):
 *   waitlist.offer-next / waitlist.expire-offer.
 */

export interface BookingWorkerDeps {
  /** Override the WhatsApp provider (tests). Defaults to the env-selected provider. */
  whatsappProvider?: WhatsAppProvider;
}

export async function registerBookingWorkers(boss: PgBoss, db: Db, env: Env, deps: BookingWorkerDeps = {}) {
  const whatsappProvider = deps.whatsappProvider ?? createWhatsAppProvider(env);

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
      await deliverNotification(db, env, whatsappProvider, job.data.tenantId, job.data.messageId);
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

/**
 * Deliver one notification through the configured provider.
 *
 * Three phases keep the (idempotent) provider HTTP call out of the DB transaction:
 *   1. read tx  — load the still-`queued` row and resolve it to a provider-neutral
 *                 OutboundMessage (template variables assembled from the domain).
 *   2. send     — provider.send() (idempotent on the message id). Transient errors
 *                 re-throw so pg-boss retries; permanent rejects mark the row failed.
 *   3. write tx — re-check `queued`, persist whatsapp_ledger, mark sent, debit.
 *
 * Idempotency is double-locked: the status guard prevents reprocessing, and the
 * provider de-dupes on idempotencyKey, so a retried send never double-bills.
 */
export async function deliverNotification(
  db: Db,
  env: Env,
  provider: WhatsAppProvider,
  tenantId: string,
  messageId: string,
): Promise<void> {
  // Phase 1 — load + resolve.
  let message: OutboundMessage | null;
  try {
    message = await runWithTenant(db, tenantId, async (tx) => {
      const rows = await tx
        .select({
          id: notificationMessages.id,
          tenantId: notificationMessages.tenantId,
          appointmentId: notificationMessages.appointmentId,
          patientId: notificationMessages.patientId,
          recipientPhone: notificationMessages.recipientPhone,
          templateKey: notificationMessages.templateKey,
          category: notificationMessages.category,
          creditCost: notificationMessages.creditCost,
          payload: notificationMessages.payload,
        })
        .from(notificationMessages)
        .where(and(eq(notificationMessages.id, messageId), eq(notificationMessages.status, "queued")))
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      return buildOutboundMessage(tx, env, {
        ...row,
        payload: (row.payload ?? {}) as Record<string, unknown>,
      });
    });
  } catch (error) {
    if (error instanceof ProviderRejectedError) {
      // Unknown/unresolvable template — permanent. Mark failed, never retry.
      console.error(`[whatsapp] resolve rejected for ${messageId}: ${error.message}`);
      await markFailed(db, tenantId, messageId);
      return;
    }
    throw error; // unexpected DB error — let pg-boss retry
  }

  if (!message) {
    return; // already sent / skipped / rolled back — idempotent no-op
  }

  // Phase 2 — send (outside any DB transaction).
  let result: SendResult;
  try {
    result = await provider.send(message);
  } catch (error) {
    const log = describeForLog({ templateKey: message.templateKey, provider: provider.name, isOtp: message.isOtp });
    if (error instanceof ProviderUnavailableError) {
      console.error(`[whatsapp] ${log} transient: ${error.message}`);
      throw error; // retryable — nothing persisted, no debit
    }
    // ProviderRejectedError or any unexpected error → permanent failure.
    console.error(`[whatsapp] ${log} rejected: ${(error as Error)?.message ?? "unknown"}`);
    await markFailed(db, tenantId, messageId);
    return;
  }

  // Phase 3 — persist + debit.
  await runWithTenant(db, tenantId, async (tx) => {
    const rows = await tx
      .select({ id: notificationMessages.id })
      .from(notificationMessages)
      .where(and(eq(notificationMessages.id, messageId), eq(notificationMessages.status, "queued")))
      .limit(1);
    if (!rows[0]) return; // a concurrent delivery already finalised it

    await tx.insert(whatsappLedger).values({
      tenantId,
      notificationMessageId: messageId,
      recipientPhone: message!.recipientPhone,
      body: ledgerBody(message!, result),
      status: result.status,
      providerMessageId: result.providerMessageId,
      providerPayload: {
        provider: provider.name,
        providerStatus: result.status,
        response: redactProviderRaw(result.raw, message!.isOtp),
      },
    });

    await tx
      .update(notificationMessages)
      .set({ status: "sent", sentAt: new Date() })
      .where(eq(notificationMessages.id, messageId));

    // Flow 9: a paid (weight > 0) send debits the clinic's credit wallet. OTP
    // (weight 0) is free and never debits. Only confirmed sends reach here.
    if (message!.creditCost > 0) {
      await debitForSend(tx, tenantId, { messageId, cost: message!.creditCost });
    }
  });
}

async function markFailed(db: Db, tenantId: string, messageId: string): Promise<void> {
  await runWithTenant(db, tenantId, async (tx) => {
    await tx
      .update(notificationMessages)
      .set({ status: "failed", failedAt: new Date() })
      .where(and(eq(notificationMessages.id, messageId), eq(notificationMessages.status, "queued")));
  });
}

/** A redaction-safe body for the ledger. OTP codes are never stored. */
function ledgerBody(message: OutboundMessage, result: SendResult): string {
  if (message.isOtp) {
    return `[otp:${message.templateKey}] code redacted`;
  }
  const raw = result.raw as { renderedArabic?: unknown; renderedEnglish?: unknown } | null;
  const ar = typeof raw?.renderedArabic === "string" ? raw.renderedArabic : undefined;
  const en = typeof raw?.renderedEnglish === "string" ? raw.renderedEnglish : undefined;
  return ar ?? en ?? `[${message.templateKey}]`;
}
