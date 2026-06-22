import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { ensureChallengeCanBeChecked, latestActiveChallenge, otpCodeMatches, otpHash, recordOtpFailure } from "../auth/service.js";
import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import { otpChallenges } from "../db/schema.js";
import { ApiError } from "../http/errors.js";
import { type SendAuthOtpDeps, generateOtpCode, sendAuthOtp } from "../whatsapp/auth-otp.js";

/**
 * Booking-funnel OTP. Reuses the global otp_challenges table + the same HMAC and
 * rate-limit/lockout machinery as operator login (5 attempts / 5 min, 1-hour
 * lockout after 3 cycles), under a distinct `booking` purpose so a booking code can
 * never be replayed as a login and vice versa. Weight 0, always free, every tier.
 *
 * Slice 3: a fresh random code is generated per challenge and delivered through the
 * WhatsApp provider via the platform/auth-scoped sendAuthOtp path — NOT through
 * notification_messages/the queue (which would force a clinic tenant and persist the
 * plaintext). Only the HMAC is stored; the raw code never lands in any DB row or log.
 */

const BOOKING_OTP_PURPOSE = "booking";
const otpTtlMilliseconds = 5 * 60 * 1000;

export async function requestBookingOtp(db: Db, env: Env, phoneE164: string, deps: SendAuthOtpDeps = {}) {
  const active = await latestActiveChallenge(db, phoneE164, BOOKING_OTP_PURPOSE);
  const now = new Date();

  if (active?.lockedUntil && active.lockedUntil > now) {
    throw new ApiError(429, "rate_limited", "Too many OTP attempts");
  }

  const challengeId = randomUUID();
  const expiresAt = new Date(now.getTime() + otpTtlMilliseconds);
  const code = generateOtpCode();
  const codeHash = otpHash(env.JWT_SECRET, challengeId, phoneE164, BOOKING_OTP_PURPOSE, code);

  await db.insert(otpChallenges).values({ id: challengeId, purpose: BOOKING_OTP_PURPOSE, phoneE164, codeHash, expiresAt });

  await sendAuthOtp(env, { templateKey: "booking_otp", recipientPhone: phoneE164, code, challengeId }, deps);

  return {
    challengeId,
    expiresAt,
    delivery: env.OTP_ALLOW_DEV_CODE ? { mode: "ledger" as const, devCode: code } : { mode: "ledger" as const },
  };
}

export async function verifyBookingOtp(db: Db, env: Env, challengeId: string, code: string, phoneE164: string) {
  const rows = await db.select().from(otpChallenges).where(eq(otpChallenges.id, challengeId)).limit(1);
  const challenge = rows[0];

  if (!challenge || challenge.purpose !== BOOKING_OTP_PURPOSE || challenge.phoneE164 !== phoneE164) {
    throw new ApiError(401, "unauthenticated", "Invalid OTP challenge");
  }

  ensureChallengeCanBeChecked(challenge);

  if (!otpCodeMatches(env, challenge, code)) {
    await recordOtpFailure(db, challenge);
  }

  await db.update(otpChallenges).set({ consumedAt: new Date() }).where(eq(otpChallenges.id, challenge.id));
}
