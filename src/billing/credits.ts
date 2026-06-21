import { eq, sql } from "drizzle-orm";

import { creditAccounts, creditLedger, tenants } from "../db/schema.js";
import type { DbTransaction } from "../db/tenant.js";
import { resolveEntitlements } from "./entitlements.js";

/* ============================================================
   Flow 9 S1 — credit accounting.

   A clinic's WhatsApp credit wallet: one `credit_accounts` row holding the live
   `balance_credits`, the tier's `monthly_allowance`, and the −25% overdraft
   `floor_credits`, mirrored by an append-only `credit_ledger`.

   Credit weights (set in src/notifications/service.ts): OTP 0 (never debits),
   utility/reminder 1, marketing 15. Monthly allowances come from the
   entitlements catalog (Free 0 / Starter 600 / Pro 2500 / Premium 8000).

   The catalog is the source of truth: `ensureCreditAccount` creates a missing
   wallet, keeps its allowance/floor synced to the clinic's current tier, and
   lazily resets the balance when a monthly cycle has elapsed (monthly credits
   reset — they do not roll over; bought recharge credits would roll over, but
   recharge is a deferred Wave-2 concern).

   SIMULATED until the pre-prod hardening pass: real card charging + real
   WhatsApp delivery. The accounting here is real, but S1 only DEBITS on a
   (simulated) send — it does NOT block paid sends past the floor (floor
   enforcement lands with the real-send hardening pass). The balance simply
   records the spend, including past the floor.
   ============================================================ */

export interface CreditState {
  balance: number;
  monthlyAllowance: number;
  /** The −25% overdraft floor (a value ≤ 0). */
  floor: number;
  /** Credits consumed this cycle (allowance − balance, never negative). */
  used: number;
}

interface CreditAccountRow {
  balanceCredits: number;
  monthlyAllowance: number;
  floorCredits: number;
  periodAnchor: Date;
}

function addMonths(date: Date, months: number): Date {
  const result = new Date(date);
  result.setMonth(result.getMonth() + months);
  return result;
}

/** The −25% overdraft floor for a monthly allowance (a non-positive number). */
function floorFor(allowance: number): number {
  // `|| 0` normalises the −0 that `-Math.ceil(0)` produces (a 0-allowance Free
  // tier) so it matches a plain 0 everywhere downstream.
  return -Math.ceil(allowance * 0.25) || 0;
}

/**
 * Resolve (creating if needed) the clinic's credit wallet, keeping its allowance
 * and floor synced to the clinic's current tier and lazily applying any monthly
 * resets that are due. Must run inside the clinic's tenant transaction
 * (`runWithTenant` / `withPermission`) so RLS scopes every read/write.
 */
export async function ensureCreditAccount(tx: DbTransaction, tenantId: string): Promise<CreditAccountRow> {
  const tenantRows = await tx
    .select({ packageKey: tenants.packageKey })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  const allowance = resolveEntitlements(tenantRows[0]?.packageKey).monthlyCredits;
  const floor = floorFor(allowance);

  const existing = await tx
    .select({
      balanceCredits: creditAccounts.balanceCredits,
      monthlyAllowance: creditAccounts.monthlyAllowance,
      floorCredits: creditAccounts.floorCredits,
      periodAnchor: creditAccounts.periodAnchor,
    })
    .from(creditAccounts)
    .where(eq(creditAccounts.tenantId, tenantId))
    .limit(1);

  if (!existing[0]) {
    const now = new Date();
    await tx
      .insert(creditAccounts)
      .values({ tenantId, balanceCredits: allowance, monthlyAllowance: allowance, floorCredits: floor, periodAnchor: now })
      .onConflictDoNothing({ target: creditAccounts.tenantId });
    await tx.insert(creditLedger).values({
      tenantId,
      delta: allowance,
      balanceAfter: allowance,
      reason: "grant",
      metadata: { opening: true },
    });
    return { balanceCredits: allowance, monthlyAllowance: allowance, floorCredits: floor, periodAnchor: now };
  }

  const account = existing[0];
  const updates: Record<string, unknown> = {};
  if (account.monthlyAllowance !== allowance) updates.monthlyAllowance = allowance;
  if (account.floorCredits !== floor) updates.floorCredits = floor;

  // Lazy monthly reset: advance the anchor a whole month at a time until it is
  // within the current cycle. Monthly credits reset (no roll-over), so the
  // balance snaps back to the allowance on each elapsed cycle.
  let anchor = account.periodAnchor;
  let balance = account.balanceCredits;
  let didReset = false;
  const now = new Date();
  while (now >= addMonths(anchor, 1)) {
    anchor = addMonths(anchor, 1);
    balance = allowance;
    didReset = true;
  }
  if (didReset) {
    updates.periodAnchor = anchor;
    updates.balanceCredits = balance;
  }

  if (Object.keys(updates).length > 0) {
    updates.updatedAt = new Date();
    await tx.update(creditAccounts).set(updates).where(eq(creditAccounts.tenantId, tenantId));
    if (didReset) {
      await tx.insert(creditLedger).values({
        tenantId,
        delta: balance - account.balanceCredits,
        balanceAfter: balance,
        reason: "monthly_reset",
        metadata: { resetTo: allowance },
      });
    }
  }

  return { balanceCredits: balance, monthlyAllowance: allowance, floorCredits: floor, periodAnchor: anchor };
}

/** The wallet state for the subscription panel. */
export async function getCreditState(tx: DbTransaction, tenantId: string): Promise<CreditState> {
  const account = await ensureCreditAccount(tx, tenantId);
  return {
    balance: account.balanceCredits,
    monthlyAllowance: account.monthlyAllowance,
    floor: account.floorCredits,
    used: Math.max(0, account.monthlyAllowance - account.balanceCredits),
  };
}

/**
 * Debit the wallet for a paid (weight > 0) send. Called from the
 * `notifications.whatsapp` worker after a message simulates delivery, inside the
 * same tenant transaction. OTP (weight 0) never reaches here. The balance write
 * is an atomic SQL decrement (no read-modify-write race between concurrent
 * sends); the ledger row snapshots the resulting balance.
 */
export async function debitForSend(
  tx: DbTransaction,
  tenantId: string,
  input: { messageId: string; cost: number },
): Promise<void> {
  if (input.cost <= 0) return;

  await ensureCreditAccount(tx, tenantId);

  const updated = await tx
    .update(creditAccounts)
    .set({ balanceCredits: sql`${creditAccounts.balanceCredits} - ${input.cost}`, updatedAt: new Date() })
    .where(eq(creditAccounts.tenantId, tenantId))
    .returning({ balanceAfter: creditAccounts.balanceCredits });

  const balanceAfter = updated[0]?.balanceAfter;
  if (balanceAfter === undefined) return; // no wallet (cross-tenant guard) — nothing to debit

  await tx.insert(creditLedger).values({
    tenantId,
    delta: -input.cost,
    balanceAfter,
    reason: "send_debit",
    notificationMessageId: input.messageId,
  });
}
