import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { ApiError } from "../http/errors.js";

/**
 * Booking-funnel tokens.
 *
 * - Session-scoped tokens (booking session) are STATELESS signed tokens that
 *   bind a session id + tenant id + expiry, so the public funnel endpoints can
 *   resolve the tenant from the token without a login. They mirror the HS256
 *   approach used by `auth/jwt.ts`.
 * - Opaque tokens (manage link, waitlist offer) are random secrets whose HMAC
 *   is stored in the DB; the raw value travels in the URL and is looked up by
 *   hash (the same shape as `auth_sessions.token_hash`).
 */

export type SessionTokenKind = "booking_session";

export type SessionScopedTokenClaims = {
  kind: SessionTokenKind;
  sessionId: string;
  tenantId: string;
  expiresAt: Date;
};

const sessionTokenClaimsSchema = z.object({
  k: z.string(),
  sid: z.string().uuid(),
  tid: z.string().uuid(),
  exp: z.number().int(),
});

export function signSessionScopedToken(secret: string, claims: SessionScopedTokenClaims) {
  const payload = Buffer.from(
    JSON.stringify({
      k: claims.kind,
      sid: claims.sessionId,
      tid: claims.tenantId,
      exp: Math.floor(claims.expiresAt.getTime() / 1000),
    }),
  ).toString("base64url");
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

export function verifySessionScopedToken(secret: string, token: string, expectedKind: SessionTokenKind) {
  const parts = token.split(".");

  if (parts.length !== 2) {
    throw new ApiError(401, "unauthenticated", "Invalid booking session token");
  }

  const payload = parts[0]!;
  const signature = parts[1]!;
  const expectedSignature = createHmac("sha256", secret).update(payload).digest("base64url");

  if (!sameSignature(signature, expectedSignature)) {
    throw new ApiError(401, "unauthenticated", "Invalid booking session token");
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    throw new ApiError(401, "unauthenticated", "Invalid booking session token");
  }

  const parsed = sessionTokenClaimsSchema.safeParse(decoded);
  const nowSeconds = Math.floor(Date.now() / 1000);

  if (!parsed.success || parsed.data.k !== expectedKind || parsed.data.exp <= nowSeconds) {
    throw new ApiError(401, "unauthenticated", "Invalid booking session token");
  }

  return {
    kind: parsed.data.k as SessionTokenKind,
    sessionId: parsed.data.sid,
    tenantId: parsed.data.tid,
    expiresAt: new Date(parsed.data.exp * 1000),
  };
}

export function generateOpaqueToken(secret: string) {
  const raw = randomBytes(24).toString("base64url");
  return { raw, hash: hashOpaqueToken(secret, raw) };
}

export function hashOpaqueToken(secret: string, raw: string) {
  return createHmac("sha256", secret).update(raw).digest("hex");
}

function sameSignature(actualSignature: string, expectedSignature: string) {
  const actualBytes = Buffer.from(actualSignature);
  const expectedBytes = Buffer.from(expectedSignature);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}
