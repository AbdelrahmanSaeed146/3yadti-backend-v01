import { eq } from "drizzle-orm";

import { withPermission } from "../auth/permissions.js";
import type { Db } from "../db/client.js";
import { subscriptions, tenants } from "../db/schema.js";
import type { DbTransaction } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";
import { getCreditState, type CreditState } from "./credits.js";
import { entitlementsResponse } from "./entitlements.js";

/* ============================================================
   Flow 9 S1 — subscription read model (the subscription panel).

   Gate: billing.view → owner + manager. Reception/doctor hold neither → 403.

   S1 is READ-ONLY: it surfaces the active tier + resolved entitlements, the
   live credit wallet, the billing-period window, auto-pay, card-on-file, and
   any grace/cancel/scheduled-downgrade state. The lifecycle mutations
   (upgrade/downgrade/cancel/auto-pay) and their OTP hot actions land in S2.

   Real card charging stays simulated (pre-prod hardening): `card_on_file` is a
   boolean and a selected paid tier is active immediately, as today.
   ============================================================ */

const PERM_VIEW = "billing.view";

export interface SubscriptionView {
  packageKey: string;
  status: string;
  autoPay: boolean;
  periodStartAt: Date;
  periodEndAt: Date;
  graceExpiresAt: Date | null;
  scheduledDowngradeTo: string | null;
  canceledAt: Date | null;
  cardOnFile: boolean;
  credits: CreditState;
}

export async function getSubscription(db: Db, userId: string, clinicId: string): Promise<SubscriptionView> {
  return withPermission(db, userId, clinicId, PERM_VIEW, async (tx) => {
    return loadSubscription(tx, clinicId);
  });
}

// ---- internals -------------------------------------------------------------

function addMonths(date: Date, months: number): Date {
  const result = new Date(date);
  result.setMonth(result.getMonth() + months);
  return result;
}

async function loadSubscription(tx: DbTransaction, clinicId: string): Promise<SubscriptionView> {
  const tenantRows = await tx
    .select({ packageKey: tenants.packageKey, cardOnFile: tenants.cardOnFile })
    .from(tenants)
    .where(eq(tenants.id, clinicId))
    .limit(1);
  const tenant = tenantRows[0];
  if (!tenant) {
    throw new ApiError(404, "not_found", "Clinic not found");
  }

  const sub = await ensureSubscription(tx, clinicId, tenant.packageKey);
  const credits = await getCreditState(tx, clinicId);

  return {
    packageKey: tenant.packageKey,
    status: sub.status,
    autoPay: sub.autoPay,
    periodStartAt: sub.periodStartAt,
    periodEndAt: sub.periodEndAt,
    graceExpiresAt: sub.graceExpiresAt,
    scheduledDowngradeTo: sub.scheduledDowngradeTo,
    canceledAt: sub.canceledAt,
    cardOnFile: tenant.cardOnFile,
    credits,
  };
}

interface SubscriptionRow {
  status: string;
  autoPay: boolean;
  periodStartAt: Date;
  periodEndAt: Date;
  graceExpiresAt: Date | null;
  scheduledDowngradeTo: string | null;
  canceledAt: Date | null;
}

/**
 * Resolve (creating if missing) the clinic's subscription row. Existing clinics
 * were backfilled by migration 0026; this lazily covers any tenant created
 * after the migration before S2 wires creation into onboarding.
 */
async function ensureSubscription(tx: DbTransaction, clinicId: string, packageKey: string): Promise<SubscriptionRow> {
  const select = {
    status: subscriptions.status,
    autoPay: subscriptions.autoPay,
    periodStartAt: subscriptions.periodStartAt,
    periodEndAt: subscriptions.periodEndAt,
    graceExpiresAt: subscriptions.graceExpiresAt,
    scheduledDowngradeTo: subscriptions.scheduledDowngradeTo,
    canceledAt: subscriptions.canceledAt,
  };

  const existing = await tx.select(select).from(subscriptions).where(eq(subscriptions.tenantId, clinicId)).limit(1);
  if (existing[0]) {
    return existing[0];
  }

  const now = new Date();
  await tx
    .insert(subscriptions)
    .values({ tenantId: clinicId, packageKey, status: "active", periodStartAt: now, periodEndAt: addMonths(now, 1), autoPay: true })
    .onConflictDoNothing({ target: subscriptions.tenantId });

  const created = await tx.select(select).from(subscriptions).where(eq(subscriptions.tenantId, clinicId)).limit(1);
  return created[0]!;
}

/** Snake_case, API-shaped subscription body. */
export function subscriptionResponse(view: SubscriptionView) {
  return {
    package_key: view.packageKey,
    entitlements: entitlementsResponse(view.packageKey),
    status: view.status,
    auto_pay: view.autoPay,
    card_on_file: view.cardOnFile,
    period_start_at: view.periodStartAt.toISOString(),
    period_end_at: view.periodEndAt.toISOString(),
    renews_on: view.periodEndAt.toISOString(),
    grace_expires_at: view.graceExpiresAt ? view.graceExpiresAt.toISOString() : null,
    scheduled_downgrade_to: view.scheduledDowngradeTo,
    canceled_at: view.canceledAt ? view.canceledAt.toISOString() : null,
    credits: {
      balance: view.credits.balance,
      monthly_allowance: view.credits.monthlyAllowance,
      floor: view.credits.floor,
      used: view.credits.used,
    },
    // Offers wallet lands in S3 (promo) / Wave-2; the panel renders no active
    // offer until then.
    active_offer: null,
  };
}
