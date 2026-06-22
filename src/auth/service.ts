import { createHmac, randomUUID } from "node:crypto";

import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";

import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import { authSessions, clinicMemberships, emailChallenges, otpChallenges, publicClinicSlugs, tenants, userEmails, userPhones, users } from "../db/schema.js";
import { type DbTransaction, runWithTenant, runWithUser } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";
import { type SendAuthOtpDeps, generateOtpCode, sendAuthOtp } from "../whatsapp/auth-otp.js";
import type { InternalTemplateKey } from "../whatsapp/provider.js";
import { type AuthSurface, signSessionToken, tokenHash, verifySessionToken } from "./jwt.js";

const otpTtlMilliseconds = 5 * 60 * 1000;
const shortLockoutMilliseconds = 5 * 60 * 1000;
const longLockoutMilliseconds = 60 * 60 * 1000;
const maxOtpAttempts = 5;
const longLockoutThreshold = 3;
const sessionTtlMilliseconds = 30 * 24 * 60 * 60 * 1000;

export type RequestOtpInput = {
  phoneE164: string;
  surface: AuthSurface;
  purpose: string;
  /**
   * Override the DELIVERED template (e.g. phone_change_otp / erasure_otp). The OTP
   * `purpose` still governs replay protection (a code minted for one purpose can
   * never verify another); this only specialises the rendered message copy.
   * Defaults to the generic login_otp.
   */
  messageTemplate?: InternalTemplateKey;
};

export type VerifyOtpInput = {
  challengeId: string;
  code: string;
  surface: AuthSurface;
};

export type RequestRecoveryEmailInput = {
  email: string;
  surface: "operator";
  purpose: "operator_recovery";
};

export type RegisterOperatorInput = {
  phoneChallengeId: string;
  phoneCode: string;
  recoveryEmailChallengeId: string;
  recoveryEmailCode: string;
  displayName?: string;
};

export type CreateOperatorClinicInput = {
  userId: string;
  displayName: string;
  slug: string;
  contactPhoneE164?: string;
};

export async function requestOtp(db: Db, env: Env, input: RequestOtpInput, deps: SendAuthOtpDeps = {}) {
  const purpose = authPurposeForSurface(input.surface);

  if (input.purpose !== purpose) {
    throw new ApiError(422, "validation_error", "OTP purpose does not match surface");
  }

  const activeChallenge = await latestActiveChallenge(db, input.phoneE164, purpose);
  const currentTime = new Date();

  if (activeChallenge?.lockedUntil && activeChallenge.lockedUntil > currentTime) {
    throw new ApiError(429, "rate_limited", "Too many OTP attempts");
  }

  const challengeId = randomUUID();
  const expiresAt = new Date(currentTime.getTime() + otpTtlMilliseconds);
  // Slice 3: a fresh random code per challenge. Only its HMAC is stored.
  const code = generateOtpCode();
  const codeHash = otpHash(env.JWT_SECRET, challengeId, input.phoneE164, purpose, code);

  await db.insert(otpChallenges).values({
    id: challengeId,
    purpose,
    phoneE164: input.phoneE164,
    codeHash,
    expiresAt,
  });

  // Deliver the raw code ONLY through the provider (platform/auth-scoped, never billed,
  // never persisted). Best-effort: a provider hiccup never breaks the auth request.
  await sendAuthOtp(env, { templateKey: input.messageTemplate ?? "login_otp", recipientPhone: input.phoneE164, code, challengeId }, deps);

  return { challengeId, expiresAt, delivery: otpDelivery(env, code) };
}

export async function verifyOtp(db: Db, env: Env, input: VerifyOtpInput) {
  const challenge = await challengeById(db, input.challengeId);

  if (!challenge || challenge.purpose !== authPurposeForSurface(input.surface)) {
    throw new ApiError(401, "unauthenticated", "Invalid OTP challenge");
  }

  ensureChallengeCanBeChecked(challenge);

  if (!otpCodeMatches(env, challenge, input.code)) {
    await recordOtpFailure(db, challenge);
  }

  await db.update(otpChallenges).set({ consumedAt: new Date() }).where(eq(otpChallenges.id, challenge.id));

  const user = await ensureUserByPhone(db, challenge.phoneE164);
  const session = await issueSession(db, env, user.id, input.surface);
  const account = await accountSummary(db, user.id);

  return {
    accessToken: session.accessToken,
    expiresAt: session.expiresAt,
    user: account.user,
    memberships: account.memberships,
  };
}

/* --------------------------- patient phone change --------------------------- */
/* PRF-04 / M-PHONE — double OTP (old number + new number). The patient keeps the
   same user account; only their phone moves. If the new number already belongs to
   another account or patient, it's blocked (merging humans is a support job). */

async function primaryUserPhone(db: Db, userId: string): Promise<string | null> {
  const rows = await db
    .select({ phoneE164: userPhones.phoneE164 })
    .from(userPhones)
    .where(and(eq(userPhones.userId, userId), eq(userPhones.isPrimary, true)))
    .limit(1);
  return rows[0]?.phoneE164 ?? null;
}

async function newPhoneIsTaken(db: Db, userId: string, newPhoneE164: string): Promise<boolean> {
  const otherUser = await userByPhone(db, newPhoneE164);
  if (otherUser && otherUser.id !== userId) {
    return true;
  }
  // Also block if the number is attached to a different patient record.
  const rows = await db.execute(sql`
    SELECT 1 FROM patient_phones pp
    JOIN patients p ON p.id = pp.patient_id
    WHERE pp.phone_e164 = ${newPhoneE164} AND p.primary_user_id IS DISTINCT FROM ${userId}::uuid
    LIMIT 1
  `);
  return (rows as unknown as { rows: unknown[] }).rows.length > 0;
}

export async function requestPhoneChange(db: Db, env: Env, userId: string, newPhoneE164: string, deps: SendAuthOtpDeps = {}) {
  const currentPhone = await primaryUserPhone(db, userId);
  if (!currentPhone) {
    throw new ApiError(409, "conflict", "No phone on this account to change");
  }
  if (currentPhone === newPhoneE164) {
    throw new ApiError(422, "validation_error", "That is already your number", [{ field: "phone", reason: "same_number" }]);
  }
  if (await newPhoneIsTaken(db, userId, newPhoneE164)) {
    throw new ApiError(409, "conflict", "That number already belongs to another account. Please contact support.", [
      { field: "phone", reason: "number_taken" },
    ]);
  }

  const oldChallenge = await requestOtp(db, env, { phoneE164: currentPhone, surface: "patient", purpose: "patient_login", messageTemplate: "phone_change_otp" }, deps);
  const newChallenge = await requestOtp(db, env, { phoneE164: newPhoneE164, surface: "patient", purpose: "patient_login", messageTemplate: "phone_change_otp" }, deps);

  return {
    oldChallengeId: oldChallenge.challengeId,
    newChallengeId: newChallenge.challengeId,
    expiresAt: newChallenge.expiresAt,
    oldDelivery: oldChallenge.delivery,
    newDelivery: newChallenge.delivery,
  };
}

/** Verify a single OTP challenge code WITHOUT issuing a session (consumes it). */
async function verifyChallengeCode(db: Db, env: Env, challengeId: string, code: string, expectedPhone: string) {
  const challenge = await challengeById(db, challengeId);
  if (!challenge || challenge.purpose !== "patient_login" || challenge.phoneE164 !== expectedPhone) {
    throw new ApiError(401, "unauthenticated", "Invalid OTP challenge");
  }
  ensureChallengeCanBeChecked(challenge);
  if (!otpCodeMatches(env, challenge, code)) {
    await recordOtpFailure(db, challenge);
  }
  await db.update(otpChallenges).set({ consumedAt: new Date() }).where(eq(otpChallenges.id, challenge.id));
}

/**
 * Verify + consume a single patient_login OTP challenge and return its phone.
 * Used by operator-assisted flows (Flow 7 phone-change / erasure) where the
 * operator holds the challenge id and the patient reads back the code, but the
 * actor is the operator (no session is issued). Throws 401/429 on bad/expired/
 * locked code (recordOtpFailure always throws on mismatch).
 */
export async function verifyOperatorOtpChallenge(db: Db, env: Env, challengeId: string, code: string): Promise<{ phoneE164: string }> {
  const challenge = await challengeById(db, challengeId);
  if (!challenge || challenge.purpose !== "patient_login") {
    throw new ApiError(401, "unauthenticated", "Invalid OTP challenge");
  }
  ensureChallengeCanBeChecked(challenge);
  if (!otpCodeMatches(env, challenge, code)) {
    await recordOtpFailure(db, challenge);
  }
  await db.update(otpChallenges).set({ consumedAt: new Date() }).where(eq(otpChallenges.id, challenge.id));
  return { phoneE164: challenge.phoneE164 };
}

export async function confirmPhoneChange(
  db: Db,
  env: Env,
  userId: string,
  input: { oldChallengeId: string; oldCode: string; newChallengeId: string; newCode: string },
) {
  const currentPhone = await primaryUserPhone(db, userId);
  if (!currentPhone) {
    throw new ApiError(409, "conflict", "No phone on this account to change");
  }

  const newChallenge = await challengeById(db, input.newChallengeId);
  if (!newChallenge) {
    throw new ApiError(401, "unauthenticated", "Invalid OTP challenge");
  }
  const newPhone = newChallenge.phoneE164;
  if (newPhone === currentPhone) {
    throw new ApiError(422, "validation_error", "That is already your number", [{ field: "phone", reason: "same_number" }]);
  }
  if (await newPhoneIsTaken(db, userId, newPhone)) {
    throw new ApiError(409, "conflict", "That number already belongs to another account. Please contact support.", [
      { field: "phone", reason: "number_taken" },
    ]);
  }

  // Both codes must check out (old proves you hold the current line; new proves
  // you hold the new line) before anything moves.
  await verifyChallengeCode(db, env, input.oldChallengeId, input.oldCode, currentPhone);
  await verifyChallengeCode(db, env, input.newChallengeId, input.newCode, newPhone);

  await runWithUser(db, userId, async (tx) => {
    await tx
      .update(userPhones)
      .set({ phoneE164: newPhone, verifiedAt: new Date() })
      .where(and(eq(userPhones.userId, userId), eq(userPhones.isPrimary, true)));
    // Keep the patient record's notification number in step (global table).
    await tx.execute(sql`
      UPDATE patient_phones SET phone_e164 = ${newPhone}, verified_at = now()
      WHERE is_primary = true AND patient_id IN (SELECT id FROM patients WHERE primary_user_id = ${userId}::uuid)
    `);
  });

  return { newPhone };
}

/* ----------------------------- hot-action OTP ------------------------------ */
/* Flow 9 S2 (P1.8) — the owner's "5 hot actions" each demand a FRESH OTP to the
   owner's phone, every time. Billing's two (cancel subscription · toggle
   auto-payment) live here as a reusable step-up: a challenge bound to the
   actor's phone AND the specific action (folded into the OTP `purpose`, so a
   code minted for "cancel" can never confirm "auto_pay"), verified+consumed
   right before the mutation. Delivery is simulated like every other OTP in this
   build — the dev code (`OTP_DEV_CODE`) verifies; the real Team-number WhatsApp
   send lands in the pre-prod hardening pass. */

export const HOT_ACTIONS = ["cancel", "auto_pay", "data_export"] as const;
export type HotAction = (typeof HOT_ACTIONS)[number];

function hotActionPurpose(action: HotAction): string {
  return `operator_hot_${action}`;
}

export async function requestHotActionOtp(db: Db, env: Env, input: { phoneE164: string; action: HotAction }, deps: SendAuthOtpDeps = {}) {
  if (!HOT_ACTIONS.includes(input.action)) {
    throw new ApiError(422, "validation_error", "Unknown hot action");
  }

  const purpose = hotActionPurpose(input.action);
  const activeChallenge = await latestActiveChallenge(db, input.phoneE164, purpose);
  const currentTime = new Date();

  if (activeChallenge?.lockedUntil && activeChallenge.lockedUntil > currentTime) {
    throw new ApiError(429, "rate_limited", "Too many OTP attempts");
  }

  const challengeId = randomUUID();
  const expiresAt = new Date(currentTime.getTime() + otpTtlMilliseconds);
  const code = generateOtpCode();
  const codeHash = otpHash(env.JWT_SECRET, challengeId, input.phoneE164, purpose, code);

  await db.insert(otpChallenges).values({ id: challengeId, purpose, phoneE164: input.phoneE164, codeHash, expiresAt });

  await sendAuthOtp(env, { templateKey: "hot_action_otp", recipientPhone: input.phoneE164, code, challengeId }, deps);

  return { challengeId, expiresAt, delivery: otpDelivery(env, code) };
}

/** Verify + consume a hot-action OTP bound to the actor's phone AND action.
 *  Throws 401/429 on bad/expired/locked code (recordOtpFailure always throws on
 *  mismatch). Returns nothing — the caller proceeds with the gated mutation. */
export async function verifyHotActionOtp(
  db: Db,
  env: Env,
  input: { challengeId: string; code: string; phoneE164: string; action: HotAction },
): Promise<void> {
  const purpose = hotActionPurpose(input.action);
  const challenge = await challengeById(db, input.challengeId);
  if (!challenge || challenge.purpose !== purpose || challenge.phoneE164 !== input.phoneE164) {
    throw new ApiError(401, "unauthenticated", "Invalid OTP challenge");
  }
  ensureChallengeCanBeChecked(challenge);
  if (!otpCodeMatches(env, challenge, input.code)) {
    await recordOtpFailure(db, challenge);
  }
  await db.update(otpChallenges).set({ consumedAt: new Date() }).where(eq(otpChallenges.id, challenge.id));
}

export async function requestRecoveryEmail(db: Db, env: Env, input: RequestRecoveryEmailInput) {
  if (input.surface !== "operator" || input.purpose !== "operator_recovery") {
    throw new ApiError(422, "validation_error", "Recovery email purpose does not match surface");
  }

  const email = normalizeEmail(input.email);
  const activeChallenge = await latestActiveEmailChallenge(db, email, input.purpose);
  const currentTime = new Date();

  if (activeChallenge?.lockedUntil && activeChallenge.lockedUntil > currentTime) {
    throw new ApiError(429, "rate_limited", "Too many email verification attempts");
  }

  const challengeId = randomUUID();
  const expiresAt = new Date(currentTime.getTime() + otpTtlMilliseconds);
  const codeHash = emailCodeHash(env.JWT_SECRET, challengeId, email, input.purpose, env.OTP_DEV_CODE);

  await db.insert(emailChallenges).values({
    id: challengeId,
    purpose: input.purpose,
    email,
    codeHash,
    expiresAt,
  });

  return {
    challengeId,
    email,
    expiresAt,
    // Recovery email stays OUT of the WhatsApp OTP path for now (no email provider):
    // its code remains the static dev code, echoed only under the dev-code flag.
    delivery: otpDelivery(env, env.OTP_DEV_CODE),
  };
}

export async function registerOperator(db: Db, env: Env, input: RegisterOperatorInput) {
  const phoneChallenge = await challengeById(db, input.phoneChallengeId);
  const recoveryEmailChallenge = await emailChallengeById(db, input.recoveryEmailChallengeId);

  if (!phoneChallenge || phoneChallenge.purpose !== "operator_login") {
    throw new ApiError(401, "unauthenticated", "Invalid phone verification challenge");
  }

  if (!recoveryEmailChallenge || recoveryEmailChallenge.purpose !== "operator_recovery") {
    throw new ApiError(401, "unauthenticated", "Invalid recovery email challenge");
  }

  ensureChallengeCanBeChecked(phoneChallenge);
  ensureChallengeCanBeChecked(recoveryEmailChallenge);

  const expectedEmailHash = emailCodeHash(
    env.JWT_SECRET,
    recoveryEmailChallenge.id,
    recoveryEmailChallenge.email,
    recoveryEmailChallenge.purpose,
    input.recoveryEmailCode,
  );

  if (!otpCodeMatches(env, phoneChallenge, input.phoneCode)) {
    await recordOtpFailure(db, phoneChallenge);
  }

  if (recoveryEmailChallenge.codeHash !== expectedEmailHash) {
    await recordEmailFailure(db, recoveryEmailChallenge);
  }

  const user = await db.transaction(async (tx) => {
    await tx.update(otpChallenges).set({ consumedAt: new Date() }).where(eq(otpChallenges.id, phoneChallenge.id));
    await tx.update(emailChallenges).set({ consumedAt: new Date() }).where(eq(emailChallenges.id, recoveryEmailChallenge.id));

    const registeredUser = await ensureUserByPhoneInTransaction(tx, phoneChallenge.phoneE164, input.displayName?.trim() || phoneChallenge.phoneE164);
    await attachRecoveryEmail(tx, registeredUser.id, recoveryEmailChallenge.email);
    return registeredUser;
  });

  const session = await issueSession(db, env, user.id, "operator");
  const account = await accountSummary(db, user.id);

  return {
    accessToken: session.accessToken,
    expiresAt: session.expiresAt,
    user: account.user,
    memberships: account.memberships,
  };
}

export async function authenticatedAccount(db: Db, env: Env, authorizationHeader: string | undefined, expectedSurface?: AuthSurface) {
  const bearerToken = authorizationHeader?.startsWith("Bearer ") ? authorizationHeader.slice("Bearer ".length) : undefined;

  if (!bearerToken) {
    throw new ApiError(401, "unauthenticated", "Missing session token");
  }

  const claims = verifySessionToken(env.JWT_SECRET, bearerToken);

  if (expectedSurface && claims.surface !== expectedSurface) {
    throw new ApiError(401, "unauthenticated", "Invalid session surface");
  }

  await ensureSessionIsActive(db, env, bearerToken, claims.userId, claims.sessionId, claims.surface);
  return accountSummary(db, claims.userId);
}

export async function listOperatorClinics(db: Db, userId: string) {
  return runWithUser(db, userId, async (tx) => membershipRows(tx));
}

export async function createOperatorClinic(db: Db, input: CreateOperatorClinicInput) {
  try {
    return await insertOperatorClinic(db, input);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new ApiError(409, "conflict", "Clinic slug is already taken");
    }

    throw error;
  }
}

async function insertOperatorClinic(db: Db, input: CreateOperatorClinicInput) {
  const tenantId = randomUUID();

  return runWithTenant(db, tenantId, async (tx) => {
    await tx.execute(sql`select set_config('app.user_id', ${input.userId}, true)`);
    await tx.insert(tenants).values({
      id: tenantId,
      slug: input.slug,
      displayName: input.displayName,
      contactPhoneE164: input.contactPhoneE164,
    });
    await tx.insert(publicClinicSlugs).values({ slug: input.slug, tenantId, isListed: false });
    await tx.insert(clinicMemberships).values({
      tenantId,
      userId: input.userId,
      roleKey: "owner",
    });

    return {
      id: tenantId,
      slug: input.slug,
      displayName: input.displayName,
      roleKey: "owner",
      status: "active",
      packageKey: "free",
    };
  });
}

function isUniqueViolation(error: unknown) {
  return pgErrorCode(error) === "23505";
}

function pgErrorCode(error: unknown, depth = 0): string | undefined {
  if (depth > 4 || typeof error !== "object" || error === null) {
    return undefined;
  }

  const record = error as Record<string, unknown>;

  if (typeof record.code === "string") {
    return record.code;
  }

  return pgErrorCode(record.cause, depth + 1);
}

export function authPurposeForSurface(surface: AuthSurface) {
  return surface === "operator" ? "operator_login" : "patient_login";
}

export function otpHash(secret: string, challengeId: string, phoneE164: string, purpose: string, code: string) {
  return createHmac("sha256", secret).update(`${challengeId}:${phoneE164}:${purpose}:${code}`).digest("hex");
}

/**
 * The OTP request response. `mode` stays "ledger" (unchanged client contract). The
 * real generated code is echoed in `devCode` ONLY when OTP_ALLOW_DEV_CODE is on
 * (dev/staging convenience for E2E/QA); when off (real production) no code is ever
 * returned in the response.
 */
function otpDelivery(env: Env, echoCode: string): { mode: "ledger"; devCode?: string } {
  return env.OTP_ALLOW_DEV_CODE ? { mode: "ledger", devCode: echoCode } : { mode: "ledger" };
}

/**
 * Does the submitted code verify this challenge? The PRIMARY match is the real
 * per-message code (its HMAC equals the stored hash). When OTP_ALLOW_DEV_CODE is on
 * (dev/staging), the static OTP_DEV_CODE is ALSO accepted so the documented `123456`
 * QA/dev/seed flows keep working. When off (real production), only the delivered
 * code verifies. `code` is already normalised to 6 ASCII digits by the route.
 */
export function otpCodeMatches(
  env: Env,
  challenge: { id: string; phoneE164: string; purpose: string; codeHash: string },
  code: string,
): boolean {
  const expectedHash = otpHash(env.JWT_SECRET, challenge.id, challenge.phoneE164, challenge.purpose, code);
  if (challenge.codeHash === expectedHash) {
    return true;
  }
  return env.OTP_ALLOW_DEV_CODE && code === env.OTP_DEV_CODE;
}

function emailCodeHash(secret: string, challengeId: string, email: string, purpose: string, code: string) {
  return createHmac("sha256", secret).update(`${challengeId}:${email}:${purpose}:${code}`).digest("hex");
}

export function normalizeEmail(rawEmail: string) {
  const email = rawEmail.trim().toLowerCase();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ApiError(422, "validation_error", "Invalid email address");
  }

  return email;
}

export async function latestActiveChallenge(db: Db, phoneE164: string, purpose: string) {
  const challengeRows = await db
    .select({ lockedUntil: otpChallenges.lockedUntil })
    .from(otpChallenges)
    .where(and(eq(otpChallenges.phoneE164, phoneE164), eq(otpChallenges.purpose, purpose), isNull(otpChallenges.consumedAt)))
    .orderBy(desc(otpChallenges.createdAt))
    .limit(1);

  return challengeRows[0];
}

async function latestActiveEmailChallenge(db: Db, email: string, purpose: string) {
  const challengeRows = await db
    .select({ lockedUntil: emailChallenges.lockedUntil })
    .from(emailChallenges)
    .where(and(eq(emailChallenges.email, email), eq(emailChallenges.purpose, purpose), isNull(emailChallenges.consumedAt)))
    .orderBy(desc(emailChallenges.createdAt))
    .limit(1);

  return challengeRows[0];
}

async function challengeById(db: Db, challengeId: string) {
  const challengeRows = await db.select().from(otpChallenges).where(eq(otpChallenges.id, challengeId)).limit(1);
  return challengeRows[0];
}

async function emailChallengeById(db: Db, challengeId: string) {
  const challengeRows = await db.select().from(emailChallenges).where(eq(emailChallenges.id, challengeId)).limit(1);
  return challengeRows[0];
}

type CheckableChallenge = {
  consumedAt: Date | null;
  expiresAt: Date;
  lockedUntil: Date | null;
  attempts: number;
};

export function ensureChallengeCanBeChecked(challenge: CheckableChallenge) {
  const currentTime = new Date();

  if (challenge.consumedAt || challenge.expiresAt <= currentTime) {
    throw new ApiError(401, "unauthenticated", "Invalid OTP challenge");
  }

  if (challenge.lockedUntil && challenge.lockedUntil > currentTime) {
    throw new ApiError(429, "rate_limited", "Too many OTP attempts");
  }

  if (challenge.attempts >= maxOtpAttempts) {
    throw new ApiError(429, "rate_limited", "Too many OTP attempts");
  }
}

export async function recordOtpFailure(db: Db, challenge: typeof otpChallenges.$inferSelect) {
  const nextAttempts = challenge.attempts + 1;
  const nextLockoutCount = nextAttempts >= maxOtpAttempts ? challenge.lockoutCount + 1 : challenge.lockoutCount;
  const lockedUntil = nextAttempts >= maxOtpAttempts ? lockoutExpiry(nextLockoutCount) : null;

  await db
    .update(otpChallenges)
    .set({ attempts: nextAttempts, lockoutCount: nextLockoutCount, lockedUntil })
    .where(eq(otpChallenges.id, challenge.id));

  if (lockedUntil && lockedUntil > new Date()) {
    throw new ApiError(429, "rate_limited", "Too many OTP attempts");
  }

  throw new ApiError(401, "unauthenticated", "Invalid OTP code");
}

async function recordEmailFailure(db: Db, challenge: typeof emailChallenges.$inferSelect) {
  const nextAttempts = challenge.attempts + 1;
  const nextLockoutCount = nextAttempts >= maxOtpAttempts ? challenge.lockoutCount + 1 : challenge.lockoutCount;
  const lockedUntil = nextAttempts >= maxOtpAttempts ? lockoutExpiry(nextLockoutCount) : null;

  await db
    .update(emailChallenges)
    .set({ attempts: nextAttempts, lockoutCount: nextLockoutCount, lockedUntil })
    .where(eq(emailChallenges.id, challenge.id));

  if (lockedUntil && lockedUntil > new Date()) {
    throw new ApiError(429, "rate_limited", "Too many email verification attempts");
  }

  throw new ApiError(401, "unauthenticated", "Invalid recovery email code");
}

function lockoutExpiry(lockoutCount: number) {
  const duration = lockoutCount >= longLockoutThreshold ? longLockoutMilliseconds : shortLockoutMilliseconds;
  return new Date(Date.now() + duration);
}

async function ensureUserByPhone(db: Db, phoneE164: string, displayName = phoneE164) {
  return db.transaction((tx) => ensureUserByPhoneInTransaction(tx, phoneE164, displayName));
}

export async function ensureUserByPhoneInTransaction(tx: DbTransaction, phoneE164: string, displayName = phoneE164) {
  const existingUser = await userByPhone(tx, phoneE164);

  if (existingUser) {
    return existingUser;
  }

  const insertedUsers = await tx.insert(users).values({ displayName }).returning({ id: users.id, displayName: users.displayName });
  const insertedUser = insertedUsers[0]!;
  const insertedPhones = await tx
    .insert(userPhones)
    .values({ userId: insertedUser.id, phoneE164, verifiedAt: new Date() })
    .onConflictDoNothing()
    .returning({ userId: userPhones.userId });

  if (insertedPhones.length > 0) {
    return insertedUser;
  }

  await tx.delete(users).where(eq(users.id, insertedUser.id));
  const concurrentUser = await userByPhone(tx, phoneE164);

  if (!concurrentUser) {
    throw new ApiError(409, "conflict", "Phone could not be claimed");
  }

  return concurrentUser;
}

async function attachRecoveryEmail(db: Db | DbTransaction, userId: string, email: string) {
  try {
    await db
      .insert(userEmails)
      .values({ userId, email, purpose: "recovery", verifiedAt: new Date() })
      .onConflictDoUpdate({
        target: [userEmails.userId, userEmails.purpose],
        set: { email, isPrimary: true, verifiedAt: new Date() },
      });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new ApiError(409, "conflict", "Recovery email is already attached to another account");
    }

    throw error;
  }
}

async function userByPhone(db: Db | DbTransaction, phoneE164: string) {
  const userRows = await db
    .select({ id: users.id, displayName: users.displayName })
    .from(userPhones)
    .innerJoin(users, eq(users.id, userPhones.userId))
    .where(eq(userPhones.phoneE164, phoneE164))
    .limit(1);

  return userRows[0];
}

async function issueSession(db: Db, env: Env, userId: string, surface: AuthSurface) {
  const sessionId = randomUUID();
  const expiresAt = new Date(Date.now() + sessionTtlMilliseconds);
  const accessToken = signSessionToken(env.JWT_SECRET, { userId, sessionId, surface, expiresAt });

  await runWithUser(db, userId, async (tx) => {
    await tx.insert(authSessions).values({
      id: sessionId,
      userId,
      surface,
      tokenHash: tokenHash(env.JWT_SECRET, accessToken),
      expiresAt,
    });
  });

  return { accessToken, expiresAt };
}

async function ensureSessionIsActive(db: Db, env: Env, accessToken: string, userId: string, sessionId: string, surface: AuthSurface) {
  await runWithUser(db, userId, async (tx) => {
    const sessionRows = await tx
      .select({ id: authSessions.id })
      .from(authSessions)
      .where(
        and(
          eq(authSessions.id, sessionId),
          eq(authSessions.userId, userId),
          eq(authSessions.surface, surface),
          eq(authSessions.tokenHash, tokenHash(env.JWT_SECRET, accessToken)),
          isNull(authSessions.revokedAt),
          gt(authSessions.expiresAt, new Date()),
        ),
      )
      .limit(1);

    if (sessionRows.length === 0) {
      throw new ApiError(401, "unauthenticated", "Invalid session token");
    }
  });
}

async function accountSummary(db: Db, userId: string) {
  return runWithUser(db, userId, async (tx) => {
    const userRows = await tx
      .select({ id: users.id, displayName: users.displayName, phoneE164: userPhones.phoneE164 })
      .from(users)
      .innerJoin(userPhones, eq(userPhones.userId, users.id))
      .where(and(eq(users.id, userId), eq(userPhones.isPrimary, true)))
      .limit(1);
    const user = userRows[0];

    if (!user) {
      throw new ApiError(401, "unauthenticated", "Invalid session token");
    }

    return {
      user,
      memberships: await membershipRows(tx),
    };
  });
}

async function membershipRows(db: DbTransaction) {
  return db
    .select({
      membershipId: clinicMemberships.id,
      tenantId: tenants.id,
      slug: tenants.slug,
      displayName: tenants.displayName,
      roleKey: clinicMemberships.roleKey,
      status: clinicMemberships.status,
      packageKey: tenants.packageKey,
    })
    .from(clinicMemberships)
    .innerJoin(tenants, eq(tenants.id, clinicMemberships.tenantId))
    .where(eq(clinicMemberships.status, "active"))
    .orderBy(tenants.displayName);
}
