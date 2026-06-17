import { createHmac, randomUUID } from "node:crypto";

import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";

import type { Env } from "../config/env.js";
import type { Db } from "../db/client.js";
import { authSessions, clinicMemberships, emailChallenges, otpChallenges, publicClinicSlugs, tenants, userEmails, userPhones, users } from "../db/schema.js";
import { type DbTransaction, runWithTenant, runWithUser } from "../db/tenant.js";
import { ApiError } from "../http/errors.js";
import { replaceClinicSpecialties, specialtySlugsFromInput } from "../specialties/service.js";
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
  specialty?: string;
  specialtySlugs?: string[];
  contactPhoneE164?: string;
};

export async function requestOtp(db: Db, env: Env, input: RequestOtpInput) {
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
  const codeHash = otpHash(env.JWT_SECRET, challengeId, input.phoneE164, purpose, env.OTP_DEV_CODE);

  await db.insert(otpChallenges).values({
    id: challengeId,
    purpose,
    phoneE164: input.phoneE164,
    codeHash,
    expiresAt,
  });

  return {
    challengeId,
    expiresAt,
    delivery: env.NODE_ENV === "production" ? { mode: "ledger" as const } : { mode: "ledger" as const, devCode: env.OTP_DEV_CODE },
  };
}

export async function verifyOtp(db: Db, env: Env, input: VerifyOtpInput) {
  const challenge = await challengeById(db, input.challengeId);

  if (!challenge || challenge.purpose !== authPurposeForSurface(input.surface)) {
    throw new ApiError(401, "unauthenticated", "Invalid OTP challenge");
  }

  ensureChallengeCanBeChecked(challenge);

  const expectedHash = otpHash(env.JWT_SECRET, challenge.id, challenge.phoneE164, challenge.purpose, input.code);

  if (challenge.codeHash !== expectedHash) {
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
    delivery: env.NODE_ENV === "production" ? { mode: "ledger" as const } : { mode: "ledger" as const, devCode: env.OTP_DEV_CODE },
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

  const expectedPhoneHash = otpHash(env.JWT_SECRET, phoneChallenge.id, phoneChallenge.phoneE164, phoneChallenge.purpose, input.phoneCode);
  const expectedEmailHash = emailCodeHash(
    env.JWT_SECRET,
    recoveryEmailChallenge.id,
    recoveryEmailChallenge.email,
    recoveryEmailChallenge.purpose,
    input.recoveryEmailCode,
  );

  if (phoneChallenge.codeHash !== expectedPhoneHash) {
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
      specialty: specialtySlugsFromInput({ specialtySlugs: input.specialtySlugs, legacySpecialty: input.specialty })[0],
      contactPhoneE164: input.contactPhoneE164,
    });
    await tx.insert(publicClinicSlugs).values({ slug: input.slug, tenantId, isListed: false });
    await replaceClinicSpecialties(tx, tenantId, { specialtySlugs: input.specialtySlugs, legacySpecialty: input.specialty });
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
    };
  });
}

function isUniqueViolation(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23505";
}

export function authPurposeForSurface(surface: AuthSurface) {
  return surface === "operator" ? "operator_login" : "patient_login";
}

function otpHash(secret: string, challengeId: string, phoneE164: string, purpose: string, code: string) {
  return createHmac("sha256", secret).update(`${challengeId}:${phoneE164}:${purpose}:${code}`).digest("hex");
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

async function latestActiveChallenge(db: Db, phoneE164: string, purpose: string) {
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

function ensureChallengeCanBeChecked(challenge: CheckableChallenge) {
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

async function recordOtpFailure(db: Db, challenge: typeof otpChallenges.$inferSelect) {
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

async function ensureUserByPhoneInTransaction(tx: DbTransaction, phoneE164: string, displayName = phoneE164) {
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
    })
    .from(clinicMemberships)
    .innerJoin(tenants, eq(tenants.id, clinicMemberships.tenantId))
    .where(eq(clinicMemberships.status, "active"))
    .orderBy(tenants.displayName);
}
