import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { ensureChallengeCanBeChecked, latestActiveChallenge, otpHash, recordOtpFailure } from "../auth/service.js";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import { otpChallenges } from "../db/schema.js";
import { ApiError } from "../http/errors.js";

/**
 * Booking-funnel OTP. Reuses the global otp_challenges table + the same HMAC and
 * rate-limit/lockout machinery as operator login (5 attempts / 5 min, 1-hour
 * lockout after 3 cycles, dev code 123456), under a distinct `booking` purpose so
 * a booking code can never be replayed as a login and vice versa. Weight 0,
 * always free, every tier.
 */

const BOOKING_OTP_PURPOSE = "booking";
const otpTtlMilliseconds = 5 * 60 * 1000;

export async function requestBookingOtp(db: Db, env: Env, phoneE164: string) {
  const active = await latestActiveChallenge(db, phoneE164, BOOKING_OTP_PURPOSE);
  const now = new Date();

  if (active?.lockedUntil && active.lockedUntil > now) {
    throw new ApiError(429, "rate_limited", "Too many OTP attempts");
  }

  const challengeId = randomUUID();
  const expiresAt = new Date(now.getTime() + otpTtlMilliseconds);
  const codeHash = otpHash(env.JWT_SECRET, challengeId, phoneE164, BOOKING_OTP_PURPOSE, env.OTP_DEV_CODE);

  await db.insert(otpChallenges).values({ id: challengeId, purpose: BOOKING_OTP_PURPOSE, phoneE164, codeHash, expiresAt });

  return {
    challengeId,
    expiresAt,
    delivery: env.NODE_ENV === "production" ? { mode: "ledger" as const } : { mode: "ledger" as const, devCode: env.OTP_DEV_CODE },
  };
}

export async function verifyBookingOtp(db: Db, env: Env, challengeId: string, code: string, phoneE164: string) {
  const rows = await db.select().from(otpChallenges).where(eq(otpChallenges.id, challengeId)).limit(1);
  const challenge = rows[0];

  if (!challenge || challenge.purpose !== BOOKING_OTP_PURPOSE || challenge.phoneE164 !== phoneE164) {
    throw new ApiError(401, "unauthenticated", "Invalid OTP challenge");
  }

  ensureChallengeCanBeChecked(challenge);

  const expectedHash = otpHash(env.JWT_SECRET, challenge.id, challenge.phoneE164, challenge.purpose, code);

  if (challenge.codeHash !== expectedHash) {
    await recordOtpFailure(db, challenge);
  }

  await db.update(otpChallenges).set({ consumedAt: new Date() }).where(eq(otpChallenges.id, challenge.id));
}
