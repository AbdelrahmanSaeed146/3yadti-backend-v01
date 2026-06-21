import { z } from "@hono/zod-openapi";

import { ApiError } from "../http/errors.js";

/**
 * Plan entitlements — the single source of truth that turns a tenant's selected
 * package into concrete feature flags and seat limits.
 *
 * Values are taken verbatim from the canonical product docs:
 *   - Packages / prices / seat caps: BRD §12.1 + §9.6
 *   - Feature tier gates: backend docs/02_ROLES_AND_PERMISSIONS.md "Tier Gates"
 *
 * Payment is assumed successful in this build, so the tenant's `package_key`
 * IS the active plan (status `active` the moment it is selected). When Flow 9
 * lands real billing, this catalog moves into the `packages`/`package_features`
 * tables (docs/01) without changing `resolveEntitlements`'s callers — the
 * resolver simply reads rows instead of these constants.
 *
 * Resolution order from CONSTANTS_AND_ENUMS §15 / doc 02 is:
 *   global kill-switch -> business-type -> tier gate -> tenant override -> client toggle.
 * Only the tier-gate layer exists today; the others are Flow 9 + founder admin.
 */

export const PACKAGE_KEYS = ["free", "starter", "pro", "premium"] as const;
export type PackageKey = (typeof PACKAGE_KEYS)[number];

export type Entitlements = {
  packageKey: PackageKey;
  displayName: string;
  monthlyPriceEgp: number;
  /** Monthly WhatsApp credit allowance (BRD §12.1): Free 0 / Starter 600 / Pro 2500 / Premium 8000. */
  monthlyCredits: number;
  features: {
    /** Online self-booking — free forever, every tier (BRD §8 law 3). */
    onlineBooking: boolean;
    /** OTP — non-toggleable, weight 0, every tier (BRD §8 law 2). */
    otp: boolean;
    /** Automated WhatsApp (reminders/alerts) — the paywall; paid tiers only. */
    whatsappAutomation: boolean;
    /** Waiting list — Pro and above. */
    waitlist: boolean;
    /** Clinic-facing reports — Pro and above. */
    reports: boolean;
    /** Multi-branch — Premium only. */
    multiBranch: boolean;
  };
  limits: {
    /** Max active doctors/practitioners (seats). */
    maxDoctors: number;
    /** Max active branches. */
    maxBranches: number;
  };
};

const CATALOG: Record<PackageKey, Entitlements> = {
  free: {
    packageKey: "free",
    displayName: "Free",
    monthlyPriceEgp: 0,
    monthlyCredits: 0,
    features: { onlineBooking: true, otp: true, whatsappAutomation: false, waitlist: false, reports: false, multiBranch: false },
    limits: { maxDoctors: 1, maxBranches: 1 },
  },
  starter: {
    packageKey: "starter",
    displayName: "Starter",
    monthlyPriceEgp: 499,
    monthlyCredits: 600,
    features: { onlineBooking: true, otp: true, whatsappAutomation: true, waitlist: false, reports: false, multiBranch: false },
    limits: { maxDoctors: 1, maxBranches: 1 },
  },
  pro: {
    packageKey: "pro",
    displayName: "Pro",
    monthlyPriceEgp: 999,
    monthlyCredits: 2500,
    features: { onlineBooking: true, otp: true, whatsappAutomation: true, waitlist: true, reports: true, multiBranch: false },
    limits: { maxDoctors: 10, maxBranches: 1 },
  },
  premium: {
    packageKey: "premium",
    displayName: "Premium",
    monthlyPriceEgp: 1999,
    monthlyCredits: 8000,
    features: { onlineBooking: true, otp: true, whatsappAutomation: true, waitlist: true, reports: true, multiBranch: true },
    limits: { maxDoctors: 25, maxBranches: 5 },
  },
};

export function isPackageKey(value: unknown): value is PackageKey {
  return typeof value === "string" && (PACKAGE_KEYS as readonly string[]).includes(value);
}

/** Resolve a (possibly unknown/legacy) package key to its entitlements; falls back to Free. */
export function resolveEntitlements(packageKey: string | null | undefined): Entitlements {
  return isPackageKey(packageKey) ? CATALOG[packageKey] : CATALOG.free;
}

/**
 * Tier ordering (Free < Starter < Pro < Premium). Drives the upgrade/downgrade
 * direction guard in Flow 9 S2: a strictly higher rank is an upgrade (instant +
 * prorated), a strictly lower rank a downgrade (immediate). Equal rank = already
 * on the plan.
 */
const PACKAGE_RANK: Record<PackageKey, number> = { free: 0, starter: 1, pro: 2, premium: 3 };

export function packageRank(packageKey: string | null | undefined): number {
  return PACKAGE_RANK[resolveEntitlements(packageKey).packageKey];
}

/** Snake_case, API-shaped entitlements for response bodies. */
export function entitlementsResponse(packageKey: string | null | undefined) {
  const entitlements = resolveEntitlements(packageKey);

  return {
    package_key: entitlements.packageKey,
    display_name: entitlements.displayName,
    monthly_price_egp: entitlements.monthlyPriceEgp,
    monthly_credits: entitlements.monthlyCredits,
    features: {
      online_booking: entitlements.features.onlineBooking,
      otp: entitlements.features.otp,
      whatsapp_automation: entitlements.features.whatsappAutomation,
      waitlist: entitlements.features.waitlist,
      reports: entitlements.features.reports,
      multi_branch: entitlements.features.multiBranch,
    },
    limits: {
      max_doctors: entitlements.limits.maxDoctors,
      max_branches: entitlements.limits.maxBranches,
    },
  };
}

/** Every tier's entitlements, low → high — the upgrade/downgrade option grid. */
export function allPlansResponse() {
  return PACKAGE_KEYS.map((key) => entitlementsResponse(key));
}

/**
 * Guard before creating a new doctor seat. A package limit is a known-resource
 * action denial (the clinic exists, the action is blocked by plan), so it is a
 * `403` with a machine-readable `package_limit:<cap>` detail the UI maps to an
 * upgrade prompt. "Hitting a cap prompts an upgrade; it never blocks existing
 * work" (BRD §9.6) — so this only blocks *adding* beyond the cap.
 */
export function assertCanAddDoctor(packageKey: string | null | undefined, activeDoctorCount: number) {
  const { packageKey: key, limits } = resolveEntitlements(packageKey);

  if (activeDoctorCount >= limits.maxDoctors) {
    throw new ApiError(403, "forbidden", `Your ${key} plan includes ${limits.maxDoctors} doctor(s). Upgrade to add more.`, [
      { field: "doctor", reason: `package_limit:${limits.maxDoctors}` },
    ]);
  }
}

/** Guard before creating a new branch seat (multi-branch is a Premium gate). */
export function assertCanAddBranch(packageKey: string | null | undefined, activeBranchCount: number) {
  const { packageKey: key, limits } = resolveEntitlements(packageKey);

  if (activeBranchCount >= limits.maxBranches) {
    throw new ApiError(403, "forbidden", `Your ${key} plan includes ${limits.maxBranches} branch(es). Upgrade to add more.`, [
      { field: "branch", reason: `package_limit:${limits.maxBranches}` },
    ]);
  }
}

/**
 * Go-live gate: the doctor/branch counts a clinic built must fit the plan it is
 * launching on. Validated at onboarding completion (the plan is chosen in the
 * final wizard step, so per-create enforcement during onboarding would trap the
 * wizard). Returns all exceeded limits at once.
 */
export function assertCountsWithinPlan(
  packageKey: string | null | undefined,
  counts: { doctors: number; branches: number },
) {
  const { packageKey: key, limits } = resolveEntitlements(packageKey);
  const details: Array<{ field: string; reason: string }> = [];

  if (counts.doctors > limits.maxDoctors) {
    details.push({ field: "doctor", reason: `package_limit:${limits.maxDoctors}` });
  }

  if (counts.branches > limits.maxBranches) {
    details.push({ field: "branch", reason: `package_limit:${limits.maxBranches}` });
  }

  if (details.length > 0) {
    throw new ApiError(
      403,
      "forbidden",
      `Your ${key} plan limits were exceeded. Upgrade the plan or reduce doctors/branches before going live.`,
      details,
    );
  }
}

export const PackageKeySchema = z.enum(PACKAGE_KEYS);

export const EntitlementsSchema = z.object({
  package_key: PackageKeySchema,
  display_name: z.string(),
  monthly_price_egp: z.number(),
  monthly_credits: z.number(),
  features: z.object({
    online_booking: z.boolean(),
    otp: z.boolean(),
    whatsapp_automation: z.boolean(),
    waitlist: z.boolean(),
    reports: z.boolean(),
    multi_branch: z.boolean(),
  }),
  limits: z.object({
    max_doctors: z.number(),
    max_branches: z.number(),
  }),
});
