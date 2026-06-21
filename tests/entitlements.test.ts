import { describe, expect, it } from "vitest";

import {
  assertCanAddBranch,
  assertCanAddDoctor,
  assertCountsWithinPlan,
  entitlementsResponse,
  resolveEntitlements,
} from "../src/billing/entitlements.js";
import { ApiError } from "../src/http/errors.js";

describe("plan entitlements catalog", () => {
  it("maps each package to its spec'd feature gates (BRD §12.1 + doc 02 tier gates)", () => {
    expect(resolveEntitlements("free")).toMatchObject({
      features: { whatsappAutomation: false, waitlist: false, reports: false, multiBranch: false },
      limits: { maxDoctors: 1, maxBranches: 1 },
    });
    expect(resolveEntitlements("starter")).toMatchObject({
      features: { whatsappAutomation: true, waitlist: false, reports: false, multiBranch: false },
      limits: { maxDoctors: 1, maxBranches: 1 },
    });
    expect(resolveEntitlements("pro")).toMatchObject({
      features: { whatsappAutomation: true, waitlist: true, reports: true, multiBranch: false },
      limits: { maxDoctors: 10, maxBranches: 1 },
    });
    expect(resolveEntitlements("premium")).toMatchObject({
      features: { whatsappAutomation: true, waitlist: true, reports: true, multiBranch: true },
      limits: { maxDoctors: 25, maxBranches: 5 },
    });
  });

  it("keeps booking + OTP on for every tier (non-toggleable hard invariants)", () => {
    for (const key of ["free", "starter", "pro", "premium"] as const) {
      const entitlements = resolveEntitlements(key);
      expect(entitlements.features.onlineBooking).toBe(true);
      expect(entitlements.features.otp).toBe(true);
    }
  });

  it("falls back to Free for unknown/legacy package keys (never silently grants paid features)", () => {
    expect(resolveEntitlements("enterprise").packageKey).toBe("free");
    expect(resolveEntitlements(null).packageKey).toBe("free");
    expect(resolveEntitlements(undefined).packageKey).toBe("free");
  });

  it("shapes a snake_case response for the API/frontend", () => {
    expect(entitlementsResponse("pro")).toEqual({
      package_key: "pro",
      display_name: "Pro",
      monthly_price_egp: 999,
      monthly_credits: 2500,
      features: { online_booking: true, otp: true, whatsapp_automation: true, waitlist: true, reports: true, multi_branch: false },
      limits: { max_doctors: 10, max_branches: 1 },
    });
  });

  it("blocks adding a doctor/branch beyond the active plan with a 403 + machine-readable detail", () => {
    expect(() => assertCanAddDoctor("free", 1)).toThrowError(ApiError);
    expect(() => assertCanAddBranch("free", 1)).toThrowError(ApiError);

    try {
      assertCanAddDoctor("free", 1);
      throw new Error("expected the doctor cap to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      const apiError = error as ApiError;
      expect(apiError.status).toBe(403);
      expect(apiError.code).toBe("forbidden");
      expect(apiError.details).toEqual([{ field: "doctor", reason: "package_limit:1" }]);
    }
  });

  it("allows adding within the plan", () => {
    expect(() => assertCanAddDoctor("pro", 9)).not.toThrow();
    expect(() => assertCanAddDoctor("free", 0)).not.toThrow();
    expect(() => assertCanAddBranch("premium", 4)).not.toThrow();
  });

  it("validates go-live counts against the selected plan and reports every exceeded limit", () => {
    expect(() => assertCountsWithinPlan("pro", { doctors: 10, branches: 1 })).not.toThrow();

    try {
      assertCountsWithinPlan("free", { doctors: 2, branches: 2 });
      throw new Error("expected the go-live gate to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      const apiError = error as ApiError;
      expect(apiError.status).toBe(403);
      expect(apiError.details).toEqual([
        { field: "doctor", reason: "package_limit:1" },
        { field: "branch", reason: "package_limit:1" },
      ]);
    }
  });
});
