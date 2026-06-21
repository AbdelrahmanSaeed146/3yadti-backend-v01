import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { writeAuditLog } from "../audit/service.js";
import { withPermission } from "../auth/permissions.js";
import type { Db } from "../db/client.js";
import { offerRedemptions, promoCodes, tenants } from "../db/schema.js";
import type { DbTransaction } from "../db/tenant.js";
import { getRequestContext } from "../http/middleware/request-context.js";
import { ApiError } from "../http/errors.js";
import { creditBonus } from "./credits.js";

/* ============================================================
   Flow 9 S3 — promo codes & the offers wallet (3yadti → clinic; never patient).

   The onboarding promo (P1.5 step 7: "validated live, shows exactly what it
   gives before applying") + the "My Offers" wallet (P1.5 / B4). A code is the
   ONLY redemption path (B4); each carries ONE benefit on ONE axis:

     · price ⊥ credits — the two axes coexist, but only one ACTIVE price offer at
       a time ("discounts can't be stacked"; same-axis collision is never a
       silent overwrite — we 409 and let the clinic choose, the e& rule).
     · types: percentage (% off — fixed amounts were rejected, A4) · free_period
       (N free months) · bonus_credits (a one-time quota gift).

   Gates (PERMISSIONS_SEED_CATALOG §7): offers.view (owner + manager) reads the
   wallet; billing.manage (owner) redeems. Codes are seeded (migration 0027)
   until the founder authoring surface (admin.rezrv.com) ships.

   SIMULATED until the pre-prod hardening pass: real card charging. A price-axis
   benefit is RECORDED + surfaced (active_offer), not charged. The credit-axis
   benefit applies for real against the S1/S2 wallet. Lifecycle (active → used at
   ends_at) resolves LAZILY on read, mirroring S2's cancel-at-period-end.
   ============================================================ */

const PERM_VIEW = "offers.view";
const PERM_MANAGE = "billing.manage";

export type PromoProgram = "acquisition" | "win_back" | "loyalty";
export type BenefitAxis = "price" | "credits";
export type BenefitType = "percentage" | "free_period" | "bonus_credits";
export type DurationKind = "first_cycle" | "n_cycles" | "lifetime";
export type OfferStatus = "available" | "scheduled" | "active" | "used" | "expired";

export type PromoInvalidReason =
  | "not_found"
  | "not_started"
  | "expired"
  | "fully_redeemed"
  | "ineligible_package"
  | "already_redeemed";

export interface PromoPreview {
  code: string;
  program: PromoProgram;
  axis: BenefitAxis;
  type: BenefitType;
  value: number;
  durationKind: DurationKind;
  durationCycles: number | null;
}

export type ValidationResult =
  | { valid: true; offer: PromoPreview }
  | { valid: false; reason: PromoInvalidReason; eligiblePackages?: string[] };

export interface OfferView {
  id: string;
  code: string;
  program: PromoProgram;
  axis: BenefitAxis;
  type: BenefitType;
  value: number;
  durationKind: DurationKind;
  status: OfferStatus;
  redeemedAt: Date | null;
  startsAt: Date | null;
  endsAt: Date | null;
}

interface PromoCodeRow {
  id: string;
  code: string;
  program: string;
  benefitAxis: string;
  benefitType: string;
  benefitValue: number;
  durationKind: string;
  durationCycles: number | null;
  eligiblePackages: string[] | null;
  maxRedemptions: number | null;
  redemptionCount: number;
  perClinicOnce: boolean;
  startsAt: Date | null;
  expiresAt: Date | null;
  isActive: boolean;
}

function requestId(): string {
  return getRequestContext()?.requestId ?? "system";
}

function normalizeCode(code: string): string {
  return code.trim().toUpperCase();
}

function addMonths(date: Date, months: number): Date {
  const result = new Date(date);
  result.setMonth(result.getMonth() + months);
  return result;
}

const PROMO_COLUMNS = {
  id: promoCodes.id,
  code: promoCodes.code,
  program: promoCodes.program,
  benefitAxis: promoCodes.benefitAxis,
  benefitType: promoCodes.benefitType,
  benefitValue: promoCodes.benefitValue,
  durationKind: promoCodes.durationKind,
  durationCycles: promoCodes.durationCycles,
  eligiblePackages: promoCodes.eligiblePackages,
  maxRedemptions: promoCodes.maxRedemptions,
  redemptionCount: promoCodes.redemptionCount,
  perClinicOnce: promoCodes.perClinicOnce,
  startsAt: promoCodes.startsAt,
  expiresAt: promoCodes.expiresAt,
  isActive: promoCodes.isActive,
};

const REDEMPTION_COLUMNS = {
  id: offerRedemptions.id,
  code: offerRedemptions.code,
  program: offerRedemptions.program,
  benefitAxis: offerRedemptions.benefitAxis,
  benefitType: offerRedemptions.benefitType,
  benefitValue: offerRedemptions.benefitValue,
  durationKind: offerRedemptions.durationKind,
  status: offerRedemptions.status,
  redeemedAt: offerRedemptions.redeemedAt,
  startsAt: offerRedemptions.startsAt,
  endsAt: offerRedemptions.endsAt,
};

type RedemptionRow = {
  id: string;
  code: string;
  program: string;
  benefitAxis: string;
  benefitType: string;
  benefitValue: number;
  durationKind: string;
  status: string;
  redeemedAt: Date | null;
  startsAt: Date | null;
  endsAt: Date | null;
};

function rowToOfferView(row: RedemptionRow): OfferView {
  return {
    id: row.id,
    code: row.code,
    program: row.program as PromoProgram,
    axis: row.benefitAxis as BenefitAxis,
    type: row.benefitType as BenefitType,
    value: row.benefitValue,
    durationKind: row.durationKind as DurationKind,
    status: row.status as OfferStatus,
    redeemedAt: row.redeemedAt,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
  };
}

async function loadTenantPackage(tx: DbTransaction, clinicId: string): Promise<string> {
  const rows = await tx.select({ packageKey: tenants.packageKey }).from(tenants).where(eq(tenants.id, clinicId)).limit(1);
  if (!rows[0]) {
    throw new ApiError(404, "not_found", "Clinic not found");
  }
  return rows[0].packageKey;
}

async function findPromoByCode(tx: DbTransaction, code: string): Promise<PromoCodeRow | null> {
  const rows = await tx.select(PROMO_COLUMNS).from(promoCodes).where(eq(promoCodes.code, code)).limit(1);
  return (rows[0] as PromoCodeRow | undefined) ?? null;
}

/* ----------------------------- validation ---------------------------------- */

/**
 * The full validate-before-apply check, tx-level so it is reusable from the
 * billing panel (offers.view), the onboarding wizard (setup access) and redeem
 * (billing.manage). Returns the matched promo alongside the result so redeem
 * does not re-query.
 */
async function resolvePromo(
  tx: DbTransaction,
  input: { code: string; packageKey: string; tenantId: string },
): Promise<{ result: ValidationResult; promo: PromoCodeRow | null }> {
  const code = normalizeCode(input.code);
  if (!code) return { result: { valid: false, reason: "not_found" }, promo: null };

  const promo = await findPromoByCode(tx, code);
  if (!promo || !promo.isActive) return { result: { valid: false, reason: "not_found" }, promo: null };

  const now = new Date();
  if (promo.startsAt && now < promo.startsAt) return { result: { valid: false, reason: "not_started" }, promo };
  if (promo.expiresAt && now > promo.expiresAt) return { result: { valid: false, reason: "expired" }, promo };
  if (promo.maxRedemptions !== null && promo.redemptionCount >= promo.maxRedemptions) {
    return { result: { valid: false, reason: "fully_redeemed" }, promo };
  }
  if (promo.eligiblePackages && !promo.eligiblePackages.includes(input.packageKey)) {
    return { result: { valid: false, reason: "ineligible_package", eligiblePackages: promo.eligiblePackages }, promo };
  }
  if (promo.perClinicOnce) {
    const prior = await tx
      .select({ id: offerRedemptions.id })
      .from(offerRedemptions)
      .where(and(eq(offerRedemptions.tenantId, input.tenantId), eq(offerRedemptions.promoCodeId, promo.id)))
      .limit(1);
    if (prior[0]) return { result: { valid: false, reason: "already_redeemed" }, promo };
  }

  return {
    result: {
      valid: true,
      offer: {
        code: promo.code,
        program: promo.program as PromoProgram,
        axis: promo.benefitAxis as BenefitAxis,
        type: promo.benefitType as BenefitType,
        value: promo.benefitValue,
        durationKind: promo.durationKind as DurationKind,
        durationCycles: promo.durationCycles,
      },
    },
    promo,
  };
}

/** tx-level validate (used by the onboarding wizard inside its setup tx). */
export async function validateForTenant(
  tx: DbTransaction,
  input: { code: string; packageKey: string; tenantId: string },
): Promise<ValidationResult> {
  return (await resolvePromo(tx, input)).result;
}

/** Billing-panel validate (offers.view → owner + manager): preview a code. */
export async function validatePromoCode(db: Db, userId: string, clinicId: string, code: string): Promise<ValidationResult> {
  return withPermission(db, userId, clinicId, PERM_VIEW, async (tx) => {
    const packageKey = await loadTenantPackage(tx, clinicId);
    return validateForTenant(tx, { code, packageKey, tenantId: clinicId });
  });
}

/* ----------------------------- redemption ---------------------------------- */

function endsAtFor(promo: PromoCodeRow, now: Date): Date | null {
  switch (promo.benefitType) {
    case "bonus_credits":
      return null; // one-time grant
    case "free_period":
      return addMonths(now, promo.benefitValue); // value = free months
    case "percentage":
      if (promo.durationKind === "lifetime") return null;
      if (promo.durationKind === "n_cycles") return addMonths(now, promo.durationCycles ?? 1);
      return addMonths(now, 1); // first_cycle
    default:
      return null;
  }
}

function invalidError(result: Extract<ValidationResult, { valid: false }>): ApiError {
  const detail = [{ field: "code", reason: result.reason }];
  switch (result.reason) {
    case "not_found":
      return new ApiError(422, "validation_error", "That promo code isn't valid.", detail);
    case "not_started":
      return new ApiError(409, "conflict", "This code isn't active yet.", detail);
    case "expired":
      return new ApiError(409, "conflict", "This code has expired.", detail);
    case "fully_redeemed":
      return new ApiError(409, "conflict", "This code has reached its redemption limit.", detail);
    case "ineligible_package":
      return new ApiError(409, "conflict", "This code isn't available on your current plan.", detail);
    case "already_redeemed":
      return new ApiError(409, "conflict", "You've already redeemed this code.", detail);
    default:
      return new ApiError(422, "validation_error", "That promo code isn't valid.", detail);
  }
}

/**
 * Apply a validated redemption inside an open tenant tx: credit the wallet
 * (bonus_credits), record the redemption row + lifecycle, bump the global
 * redemption count, and audit. Caller must have validated + (for price offers)
 * checked the no-stacking guard first.
 */
export async function applyRedemption(
  tx: DbTransaction,
  input: { tenantId: string; userId: string | null; promo: PromoCodeRow },
): Promise<OfferView> {
  const { tenantId, userId, promo } = input;
  const now = new Date();
  const endsAt = endsAtFor(promo, now);
  const status: OfferStatus = promo.benefitType === "bonus_credits" ? "used" : "active";

  if (promo.benefitType === "bonus_credits") {
    await creditBonus(tx, tenantId, promo.benefitValue, "offer_bonus", { code: promo.code, program: promo.program });
  }

  const inserted = await tx
    .insert(offerRedemptions)
    .values({
      tenantId,
      promoCodeId: promo.id,
      code: promo.code,
      program: promo.program,
      benefitAxis: promo.benefitAxis,
      benefitType: promo.benefitType,
      benefitValue: promo.benefitValue,
      durationKind: promo.durationKind,
      status,
      redeemedByUserId: userId,
      redeemedAt: now,
      startsAt: now,
      endsAt,
    })
    .returning(REDEMPTION_COLUMNS);

  await tx
    .update(promoCodes)
    .set({ redemptionCount: sql`${promoCodes.redemptionCount} + 1`, updatedAt: now })
    .where(eq(promoCodes.id, promo.id));

  const offer = rowToOfferView(inserted[0] as RedemptionRow);

  await writeAuditLog(tx, {
    tenantId,
    actorUserId: userId,
    action: "offer.redeem",
    targetType: "offer",
    targetId: offer.id,
    requestId: requestId(),
    metadata: { code: promo.code, program: promo.program, axis: promo.benefitAxis, type: promo.benefitType, value: promo.benefitValue },
  });

  return offer;
}

/** Redeem a code from the billing panel (billing.manage → owner only). */
export async function redeemPromoCode(db: Db, userId: string, clinicId: string, code: string): Promise<{ offer: OfferView }> {
  return withPermission(db, userId, clinicId, PERM_MANAGE, async (tx) => {
    const packageKey = await loadTenantPackage(tx, clinicId);
    const { result, promo } = await resolvePromo(tx, { code, packageKey, tenantId: clinicId });
    if (!result.valid) {
      throw invalidError(result);
    }
    if (promo!.benefitAxis === "price") {
      await assertNoActivePriceOffer(tx, clinicId);
    }
    const offer = await applyRedemption(tx, { tenantId: clinicId, userId, promo: promo! });
    return { offer };
  });
}

/* ----------------------------- wallet read --------------------------------- */

/**
 * Lazy lifecycle resolution: a time-bounded benefit whose `ends_at` has passed
 * becomes `used`; a `scheduled` benefit whose `starts_at` has arrived becomes
 * `active`. Cron-driven resolution lands with the billing hardening pass.
 */
async function resolveStatuses(tx: DbTransaction, clinicId: string): Promise<void> {
  const now = new Date();
  await tx
    .update(offerRedemptions)
    .set({ status: "used", updatedAt: now })
    .where(
      and(
        eq(offerRedemptions.tenantId, clinicId),
        inArray(offerRedemptions.status, ["active", "scheduled"]),
        sql`${offerRedemptions.endsAt} is not null and ${offerRedemptions.endsAt} < ${now}`,
      ),
    );
  await tx
    .update(offerRedemptions)
    .set({ status: "active", updatedAt: now })
    .where(
      and(
        eq(offerRedemptions.tenantId, clinicId),
        eq(offerRedemptions.status, "scheduled"),
        sql`${offerRedemptions.startsAt} <= ${now} and (${offerRedemptions.endsAt} is null or ${offerRedemptions.endsAt} >= ${now})`,
      ),
    );
}

/** The single active PRICE offer (the one affecting the displayed price), or null. */
export async function loadActiveOffer(tx: DbTransaction, clinicId: string): Promise<OfferView | null> {
  await resolveStatuses(tx, clinicId);
  const rows = await tx
    .select(REDEMPTION_COLUMNS)
    .from(offerRedemptions)
    .where(and(eq(offerRedemptions.tenantId, clinicId), eq(offerRedemptions.benefitAxis, "price"), eq(offerRedemptions.status, "active")))
    .orderBy(desc(offerRedemptions.redeemedAt))
    .limit(1);
  return rows[0] ? rowToOfferView(rows[0] as RedemptionRow) : null;
}

/** Whether the clinic already has an active/scheduled price offer (one at a time). */
async function hasActivePriceOffer(tx: DbTransaction, clinicId: string): Promise<boolean> {
  await resolveStatuses(tx, clinicId);
  const rows = await tx
    .select({ id: offerRedemptions.id })
    .from(offerRedemptions)
    .where(
      and(
        eq(offerRedemptions.tenantId, clinicId),
        eq(offerRedemptions.benefitAxis, "price"),
        inArray(offerRedemptions.status, ["active", "scheduled"]),
      ),
    )
    .limit(1);
  return Boolean(rows[0]);
}

/** Guard: refuse a second active price offer (no silent overwrite — B4 / e& rule). */
async function assertNoActivePriceOffer(tx: DbTransaction, clinicId: string): Promise<void> {
  if (await hasActivePriceOffer(tx, clinicId)) {
    throw new ApiError(409, "conflict", "You already have an active price offer — discounts can't be stacked.", [
      { field: "code", reason: "price_offer_active" },
    ]);
  }
}

/**
 * tx-level redeem used by the onboarding go-live path (P1.5 step 7 → the code
 * picked during setup is applied as the clinic publishes). Non-fatal: returns
 * null if the stored code no longer validates or would stack a price offer —
 * go-live must never break, and the code stays on the tenant for a manual retry.
 */
export async function redeemForTenant(
  tx: DbTransaction,
  input: { tenantId: string; userId: string | null; code: string; packageKey: string },
): Promise<OfferView | null> {
  const { result, promo } = await resolvePromo(tx, { code: input.code, packageKey: input.packageKey, tenantId: input.tenantId });
  if (!result.valid || !promo) return null;
  if (promo.benefitAxis === "price" && (await hasActivePriceOffer(tx, input.tenantId))) return null;
  return applyRedemption(tx, { tenantId: input.tenantId, userId: input.userId, promo });
}

/** The whole wallet (offers.view → owner + manager). */
export async function listOffers(db: Db, userId: string, clinicId: string): Promise<OfferView[]> {
  return withPermission(db, userId, clinicId, PERM_VIEW, async (tx) => {
    await resolveStatuses(tx, clinicId);
    const rows = await tx
      .select(REDEMPTION_COLUMNS)
      .from(offerRedemptions)
      .where(eq(offerRedemptions.tenantId, clinicId))
      .orderBy(desc(offerRedemptions.redeemedAt));
    return rows.map((row) => rowToOfferView(row as RedemptionRow));
  });
}

/* ----------------------------- responses ----------------------------------- */

export function offerResponse(offer: OfferView) {
  return {
    id: offer.id,
    code: offer.code,
    program: offer.program,
    axis: offer.axis,
    type: offer.type,
    value: offer.value,
    duration_kind: offer.durationKind,
    status: offer.status,
    redeemed_at: offer.redeemedAt ? offer.redeemedAt.toISOString() : null,
    starts_at: offer.startsAt ? offer.startsAt.toISOString() : null,
    ends_at: offer.endsAt ? offer.endsAt.toISOString() : null,
  };
}

export function promoValidationResponse(result: ValidationResult) {
  if (result.valid) {
    return {
      valid: true as const,
      reason: null,
      offer: {
        code: result.offer.code,
        program: result.offer.program,
        axis: result.offer.axis,
        type: result.offer.type,
        value: result.offer.value,
        duration_kind: result.offer.durationKind,
        duration_cycles: result.offer.durationCycles,
      },
      eligible_packages: null,
    };
  }
  return {
    valid: false as const,
    reason: result.reason,
    offer: null,
    eligible_packages: result.eligiblePackages ?? null,
  };
}
