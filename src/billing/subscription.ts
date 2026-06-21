import { eq } from "drizzle-orm";

import { writeAuditLog } from "../audit/service.js";
import { requirePermission, withPermission } from "../auth/permissions.js";
import { type HotAction, requestHotActionOtp, verifyHotActionOtp } from "../auth/service.js";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import { subscriptions, tenants } from "../db/schema.js";
import type { DbTransaction } from "../db/tenant.js";
import { getRequestContext } from "../http/middleware/request-context.js";
import { ApiError } from "../http/errors.js";
import { getCreditState, type CreditState } from "./credits.js";
import { allPlansResponse, entitlementsResponse, isPackageKey, packageRank, resolveEntitlements } from "./entitlements.js";
import { loadActiveOffer, offerResponse, type OfferView } from "./offers.js";

/* ============================================================
   Flow 9 — subscription read model + lifecycle (the subscription panel, MNY-01).

   Gates (PERMISSIONS_SEED_CATALOG §7):
     · billing.view   → owner + manager (read the panel). Reception/doctor 403.
     · billing.manage → owner only (every mutation). Manager is read-only.

   S2 wires the lifecycle the docs describe (P1.5 / P1.8, M-UPG / M-DOWN / M-HOT):
     · Upgrade   — instant + prorated (BRD §12: "mid-term tier changes charged
                   proportionally"); features + credit quota jump immediately.
                   NOT a hot action.
     · Downgrade — immediate ("it happens exactly as stated"); the lost
                   entitlements (automation, reports…) stop at once. NOT a hot
                   action.
     · Cancel    — one of the five hot actions: fresh OTP, then the paid period
                   RUNS OUT and the clinic lazily drops to Free (win-back is a
                   later concern). Status → canceled, scheduled_downgrade_to=free.
     · Auto-pay  — a hot action both directions: fresh OTP, then toggle.

   SIMULATED until the pre-prod hardening pass: real card charging (the prorated
   amount is recorded, not charged) and the period-end drop is resolved LAZILY on
   read (a pg-boss cron + the 7-day payment-grace ladder land in hardening). The
   credit accounting itself is real.
   ============================================================ */

const PERM_VIEW = "billing.view";
const PERM_MANAGE = "billing.manage";

function requestId(): string {
  return getRequestContext()?.requestId ?? "system";
}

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
  /** The active price-axis offer (discount / free period), or null (S3). */
  activeOffer: OfferView | null;
}

/** Outcome of a billing mutation: the fresh panel view + any (simulated) charge. */
export interface SubscriptionMutationResult {
  view: SubscriptionView;
  /** Prorated amount a real processor WOULD charge (simulated — recorded only). */
  proratedEgp?: number;
}

export async function getSubscription(db: Db, userId: string, clinicId: string): Promise<SubscriptionView> {
  return withPermission(db, userId, clinicId, PERM_VIEW, async (tx) => {
    return loadSubscription(tx, clinicId);
  });
}

/* ----------------------------- mutations ----------------------------------- */

/** M-UPG — move to a strictly higher tier. Instant, prorated, owner-only. */
export async function upgradeSubscription(db: Db, userId: string, clinicId: string, targetKey: string): Promise<SubscriptionMutationResult> {
  if (!isPackageKey(targetKey)) {
    throw new ApiError(422, "validation_error", "Unknown package", [{ field: "package_key", reason: "unknown" }]);
  }

  return withPermission(db, userId, clinicId, PERM_MANAGE, async (tx) => {
    const { tenant, sub } = await loadForMutation(tx, clinicId);
    const curRank = packageRank(tenant.packageKey);
    const tgtRank = packageRank(targetKey);

    if (tgtRank < curRank) {
      throw new ApiError(422, "validation_error", "That is a lower tier — use downgrade instead.", [{ field: "package_key", reason: "not_an_upgrade" }]);
    }
    if (tgtRank === curRank && sub.status === "active") {
      throw new ApiError(409, "conflict", "You are already on this plan.", [{ field: "package_key", reason: "already_on_plan" }]);
    }

    const reactivating = sub.status !== "active";
    const now = new Date();
    const proratedEgp = proratedCharge(resolveEntitlements(targetKey).monthlyPriceEgp, reactivating ? null : sub, now);

    // The active billing window continues on a mid-cycle upgrade; a reactivation
    // (resuming after a cancel) opens a fresh monthly period.
    const subUpdate: Record<string, unknown> = {
      packageKey: targetKey,
      status: "active",
      scheduledDowngradeTo: null,
      canceledAt: null,
      updatedAt: now,
    };
    if (reactivating) {
      subUpdate.periodStartAt = now;
      subUpdate.periodEndAt = addMonths(now, 1);
      subUpdate.autoPay = true; // auto-pay defaults ON when (re)subscribing
    }
    await tx.update(subscriptions).set(subUpdate).where(eq(subscriptions.tenantId, clinicId));

    // A paid plan implies a card + a successful (simulated) charge.
    await tx.update(tenants).set({ packageKey: targetKey, cardOnFile: true, updatedAt: now }).where(eq(tenants.id, clinicId));

    await getCreditState(tx, clinicId); // reconcile the wallet to the new tier (tops up the bundle delta)

    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "billing.upgrade",
      targetType: "subscription",
      targetId: clinicId,
      requestId: requestId(),
      metadata: { from: tenant.packageKey, to: targetKey, proratedEgp, reactivated: reactivating },
    });

    return { view: await loadSubscription(tx, clinicId), proratedEgp };
  });
}

/** M-DOWN — move to a strictly lower tier. Immediate, owner-only, no OTP. */
export async function downgradeSubscription(db: Db, userId: string, clinicId: string, targetKey: string): Promise<SubscriptionMutationResult> {
  if (!isPackageKey(targetKey)) {
    throw new ApiError(422, "validation_error", "Unknown package", [{ field: "package_key", reason: "unknown" }]);
  }

  return withPermission(db, userId, clinicId, PERM_MANAGE, async (tx) => {
    const { tenant } = await loadForMutation(tx, clinicId);
    const curRank = packageRank(tenant.packageKey);
    const tgtRank = packageRank(targetKey);

    if (tgtRank > curRank) {
      throw new ApiError(422, "validation_error", "That is a higher tier — use upgrade instead.", [{ field: "package_key", reason: "not_a_downgrade" }]);
    }
    if (tgtRank === curRank) {
      throw new ApiError(409, "conflict", "You are already on this plan.", [{ field: "package_key", reason: "already_on_plan" }]);
    }

    const now = new Date();
    const toFree = tgtRank === 0;
    // An explicit downgrade supersedes any pending cancel and keeps the billing
    // window; dropping to Free has nothing to auto-pay.
    const subUpdate: Record<string, unknown> = { packageKey: targetKey, status: "active", scheduledDowngradeTo: null, canceledAt: null, updatedAt: now };
    if (toFree) subUpdate.autoPay = false;
    await tx.update(subscriptions).set(subUpdate).where(eq(subscriptions.tenantId, clinicId));

    await tx.update(tenants).set({ packageKey: targetKey, updatedAt: now }).where(eq(tenants.id, clinicId));

    await getCreditState(tx, clinicId); // reconcile the wallet down to the new tier (caps the balance)

    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: userId,
      action: "billing.downgrade",
      targetType: "subscription",
      targetId: clinicId,
      requestId: requestId(),
      metadata: { from: tenant.packageKey, to: targetKey },
    });

    return { view: await loadSubscription(tx, clinicId) };
  });
}

/** Issue a fresh hot-action OTP to the owner's phone (P1.8). Owner-only. */
export async function requestBillingHotAction(db: Db, env: Env, userId: string, clinicId: string, phoneE164: string | null, action: HotAction) {
  await requirePermission(db, userId, clinicId, PERM_MANAGE);
  if (!phoneE164) {
    throw new ApiError(409, "conflict", "No phone on this account to send the code to.");
  }
  return requestHotActionOtp(db, env, { phoneE164, action });
}

/** M-HOT cancel — fresh OTP, then schedule the drop to Free at period end. */
export async function cancelSubscription(
  db: Db,
  env: Env,
  account: { id: string; phoneE164: string | null },
  clinicId: string,
  otp: { challengeId: string; code: string },
): Promise<SubscriptionView> {
  await verifyHotActionOtp(db, env, { challengeId: otp.challengeId, code: otp.code, phoneE164: account.phoneE164 ?? "", action: "cancel" });

  return withPermission(db, account.id, clinicId, PERM_MANAGE, async (tx) => {
    const { tenant, sub } = await loadForMutation(tx, clinicId);
    if (packageRank(tenant.packageKey) === 0) {
      throw new ApiError(409, "conflict", "You are on the Free plan — there is nothing to cancel.");
    }
    if (sub.status === "canceled") {
      throw new ApiError(409, "conflict", "Your subscription is already canceled.");
    }

    const now = new Date();
    // The paid period runs out first; scheduled_downgrade_to records the pending
    // drop, applied lazily on read once period_end_at passes.
    await tx
      .update(subscriptions)
      .set({ status: "canceled", canceledAt: now, scheduledDowngradeTo: "free", autoPay: false, updatedAt: now })
      .where(eq(subscriptions.tenantId, clinicId));

    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: account.id,
      action: "billing.cancel",
      targetType: "subscription",
      targetId: clinicId,
      requestId: requestId(),
      metadata: { from: tenant.packageKey, effectiveAt: sub.periodEndAt.toISOString(), scheduledDowngradeTo: "free" },
    });

    return loadSubscription(tx, clinicId);
  });
}

/** M-HOT auto-pay — fresh OTP, then toggle. */
export async function setAutoPay(
  db: Db,
  env: Env,
  account: { id: string; phoneE164: string | null },
  clinicId: string,
  input: { enabled: boolean; challengeId: string; code: string },
): Promise<SubscriptionView> {
  await verifyHotActionOtp(db, env, { challengeId: input.challengeId, code: input.code, phoneE164: account.phoneE164 ?? "", action: "auto_pay" });

  return withPermission(db, account.id, clinicId, PERM_MANAGE, async (tx) => {
    const { sub } = await loadForMutation(tx, clinicId);
    const now = new Date();
    await tx.update(subscriptions).set({ autoPay: input.enabled, updatedAt: now }).where(eq(subscriptions.tenantId, clinicId));

    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: account.id,
      action: "billing.auto_pay",
      targetType: "subscription",
      targetId: clinicId,
      requestId: requestId(),
      metadata: { from: sub.autoPay, to: input.enabled },
    });

    return loadSubscription(tx, clinicId);
  });
}

// ---- internals -------------------------------------------------------------

function addMonths(date: Date, months: number): Date {
  const result = new Date(date);
  result.setMonth(result.getMonth() + months);
  return result;
}

/** The fraction of the current period still ahead of `now`, clamped to [0, 1]. */
function proratedCharge(monthlyPriceEgp: number, sub: { periodStartAt: Date; periodEndAt: Date } | null, now: Date): number {
  if (!sub) return monthlyPriceEgp; // reactivation opens a fresh full period
  const total = sub.periodEndAt.getTime() - sub.periodStartAt.getTime();
  if (total <= 0) return monthlyPriceEgp;
  const remaining = Math.max(0, Math.min(1, (sub.periodEndAt.getTime() - now.getTime()) / total));
  return Math.round(monthlyPriceEgp * remaining);
}

async function loadForMutation(tx: DbTransaction, clinicId: string): Promise<{ tenant: { packageKey: string; cardOnFile: boolean }; sub: SubscriptionRow }> {
  const tenantRows = await tx.select({ packageKey: tenants.packageKey, cardOnFile: tenants.cardOnFile }).from(tenants).where(eq(tenants.id, clinicId)).limit(1);
  const tenant = tenantRows[0];
  if (!tenant) {
    throw new ApiError(404, "not_found", "Clinic not found");
  }
  const sub = await ensureSubscription(tx, clinicId, tenant.packageKey);
  return { tenant, sub };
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

  let sub = await ensureSubscription(tx, clinicId, tenant.packageKey);
  let packageKey = tenant.packageKey;

  // Lazy lifecycle resolution: a canceled subscription whose paid period has
  // elapsed drops to its scheduled tier (Free). Real cron-driven enforcement +
  // the payment-grace ladder land in the pre-prod hardening pass.
  if (sub.status === "canceled" && sub.scheduledDowngradeTo && new Date() >= sub.periodEndAt && packageKey !== sub.scheduledDowngradeTo) {
    const to = sub.scheduledDowngradeTo;
    await tx.update(tenants).set({ packageKey: to, cardOnFile: false, updatedAt: new Date() }).where(eq(tenants.id, clinicId));
    await tx.update(subscriptions).set({ packageKey: to, scheduledDowngradeTo: null, updatedAt: new Date() }).where(eq(subscriptions.tenantId, clinicId));
    await writeAuditLog(tx, {
      tenantId: clinicId,
      actorUserId: null,
      action: "billing.downgrade_applied",
      targetType: "subscription",
      targetId: clinicId,
      requestId: requestId(),
      metadata: { from: packageKey, to, trigger: "cancel_period_end" },
    });
    packageKey = to;
    tenant.cardOnFile = false;
    sub = { ...sub, packageKey: to, scheduledDowngradeTo: null };
  }

  const credits = await getCreditState(tx, clinicId);
  const activeOffer = await loadActiveOffer(tx, clinicId);

  return {
    packageKey,
    status: sub.status,
    autoPay: sub.autoPay,
    periodStartAt: sub.periodStartAt,
    periodEndAt: sub.periodEndAt,
    graceExpiresAt: sub.graceExpiresAt,
    scheduledDowngradeTo: sub.scheduledDowngradeTo,
    canceledAt: sub.canceledAt,
    cardOnFile: tenant.cardOnFile,
    credits,
    activeOffer,
  };
}

interface SubscriptionRow {
  packageKey: string;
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
 * after the migration before onboarding wires creation in.
 */
async function ensureSubscription(tx: DbTransaction, clinicId: string, packageKey: string): Promise<SubscriptionRow> {
  const select = {
    packageKey: subscriptions.packageKey,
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
    // The full plan catalog so the panel can render the upgrade/downgrade grid
    // (each tier's price + what it unlocks) without a second round-trip.
    available_plans: allPlansResponse(),
    // The active price-axis offer (S3) — a discount/free-period the panel renders
    // inline; the full wallet is the GET /offers endpoint (My Offers — thin MVP).
    active_offer: view.activeOffer ? offerResponse(view.activeOffer) : null,
  };
}
