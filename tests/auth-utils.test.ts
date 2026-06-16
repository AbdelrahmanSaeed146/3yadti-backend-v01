import { describe, expect, it } from "vitest";

import { signSessionToken, tokenHash, verifySessionToken } from "../src/auth/jwt.js";
import { normalizeOtpCode, normalizePhoneToE164 } from "../src/auth/phone.js";

describe("auth utilities", () => {
  it("normalizes Arabic-Indic OTP and Egyptian mobile numbers", () => {
    expect(normalizeOtpCode("١٢٣٤٥٦")).toBe("123456");
    expect(normalizePhoneToE164("٠١٠ ١٢٣٤ ٥٦٧٨")).toBe("+201012345678");
  });

  it("signs and verifies session JWTs", () => {
    const secret = "test-secret-at-least-sixteen-chars";
    const expiresAt = new Date(Date.now() + 60_000);
    const accessToken = signSessionToken(secret, {
      userId: "11111111-1111-4111-8111-111111111111",
      sessionId: "22222222-2222-4222-8222-222222222222",
      surface: "operator",
      expiresAt,
    });

    expect(verifySessionToken(secret, accessToken)).toMatchObject({
      userId: "11111111-1111-4111-8111-111111111111",
      sessionId: "22222222-2222-4222-8222-222222222222",
      surface: "operator",
    });
    expect(tokenHash(secret, accessToken)).toHaveLength(64);
  });
});
