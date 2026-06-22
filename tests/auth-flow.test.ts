import { randomUUID } from "node:crypto";

import "dotenv/config";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { loadEnv, type Env } from "../src/config/env.js";
import { createDb } from "../src/db/client.js";

const databaseUrl = process.env.DATABASE_URL;
const jwtSecret = process.env.JWT_SECRET;
const describeWithDb = databaseUrl && jwtSecret ? describe : describe.skip;

describeWithDb("operator auth flow", () => {
  let env: Env;
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let accessToken = "";
  let tenantId = "";

  const phoneE164 = uniqueEgyptianPhone();
  const registerPhoneE164 = uniqueEgyptianPhone();
  const duplicateEmailPhoneE164 = uniqueEgyptianPhone();
  const localPhone = phoneE164.replace("+20", "0");
  const registerLocalPhone = registerPhoneE164.replace("+20", "0");
  const duplicateEmailLocalPhone = duplicateEmailPhoneE164.replace("+20", "0");
  const recoveryEmail = `owner-${randomUUID().slice(0, 8)}@example.test`;
  const clinicSlug = `flow-${randomUUID().slice(0, 8)}`;

  beforeAll(() => {
    env = loadEnv();
    const database = createDb(env.DATABASE_URL, { runtimeRole: env.DATABASE_RUNTIME_ROLE });
    pool = database.pool;
    app = createApp({ db: database.db, env });
  });

  afterAll(async () => {
    if (tenantId) {
      await deleteTenant(pool, tenantId);
    }

    await pool.query("delete from users where id in (select user_id from user_phones where phone_e164 = any($1::text[]))", [
      [phoneE164, registerPhoneE164, duplicateEmailPhoneE164],
    ]);
    await pool.end();
  });

  it("logs an operator in with dev OTP and returns the account", async () => {
    const requestResponse = await app.request("/v1/auth/otp/request", {
      method: "POST",
      body: JSON.stringify({
        phone: toArabicIndic(localPhone),
        surface: "operator",
        purpose: "operator_login",
      }),
      headers: { "Content-Type": "application/json" },
    });

    expect(requestResponse.status).toBe(201);
    const challenge = (await requestResponse.json()) as { challenge_id: string; delivery: { dev_code?: string } };

    if (env.OTP_ALLOW_DEV_CODE) {
      // Slice 3: dev_code now echoes the REAL per-message code (a fresh random
      // 6-digit), not the static OTP_DEV_CODE. Verifying with OTP_DEV_CODE still
      // works below via the explicit dev-code bypass.
      expect(challenge.delivery.dev_code).toMatch(/^\d{6}$/);
    }

    const verifyResponse = await app.request("/v1/auth/otp/verify", {
      method: "POST",
      body: JSON.stringify({
        challenge_id: challenge.challenge_id,
        code: toArabicIndic(env.OTP_DEV_CODE),
        surface: "operator",
      }),
      headers: { "Content-Type": "application/json" },
    });

    expect(verifyResponse.status).toBe(200);
    const session = (await verifyResponse.json()) as { access_token: string; user: { phone_e164: string }; memberships: unknown[] };
    accessToken = session.access_token;

    expect(session.user.phone_e164).toBe(phoneE164);
    expect(session.memberships).toEqual([]);

    const accountResponse = await app.request("/v1/operator/account", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    expect(accountResponse.status).toBe(200);
    await expect(accountResponse.json()).resolves.toMatchObject({
      user: { phone_e164: phoneE164 },
      memberships: [],
    });
  });

  it("rejects a consumed OTP challenge", async () => {
    const challengeResponse = await app.request("/v1/auth/otp/request", {
      method: "POST",
      body: JSON.stringify({ phone: localPhone, surface: "operator", purpose: "operator_login" }),
      headers: { "Content-Type": "application/json" },
    });
    const challenge = (await challengeResponse.json()) as { challenge_id: string };

    const verifyRequest = {
      method: "POST",
      body: JSON.stringify({ challenge_id: challenge.challenge_id, code: env.OTP_DEV_CODE, surface: "operator" }),
      headers: { "Content-Type": "application/json" },
    };

    expect((await app.request("/v1/auth/otp/verify", verifyRequest)).status).toBe(200);
    expect((await app.request("/v1/auth/otp/verify", verifyRequest)).status).toBe(401);
  });

  it("registers an operator only after phone and recovery email verification", async () => {
    const phoneChallengeResponse = await app.request("/v1/auth/otp/request", {
      method: "POST",
      body: JSON.stringify({ phone: registerLocalPhone, surface: "operator", purpose: "operator_login" }),
      headers: { "Content-Type": "application/json" },
    });
    const phoneChallenge = (await phoneChallengeResponse.json()) as { challenge_id: string };

    const emailChallengeResponse = await app.request("/v1/auth/email/request", {
      method: "POST",
      body: JSON.stringify({ email: recoveryEmail, surface: "operator", purpose: "operator_recovery" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(emailChallengeResponse.status).toBe(201);
    const emailChallenge = (await emailChallengeResponse.json()) as { challenge_id: string; delivery: { dev_code?: string } };

    if (env.NODE_ENV !== "production") {
      expect(emailChallenge.delivery.dev_code).toBe(env.OTP_DEV_CODE);
    }

    const registerResponse = await app.request("/v1/auth/operator/register", {
      method: "POST",
      body: JSON.stringify({
        phone_challenge_id: phoneChallenge.challenge_id,
        phone_code: env.OTP_DEV_CODE,
        recovery_email_challenge_id: emailChallenge.challenge_id,
        recovery_email_code: env.OTP_DEV_CODE,
        display_name: "Registered Owner",
      }),
      headers: { "Content-Type": "application/json" },
    });

    expect(registerResponse.status).toBe(200);
    const session = (await registerResponse.json()) as { access_token: string; user: { phone_e164: string; display_name: string } };
    expect(session.user).toMatchObject({ phone_e164: registerPhoneE164, display_name: "Registered Owner" });

    const duplicateRegisterResponse = await app.request("/v1/auth/operator/register", {
      method: "POST",
      body: JSON.stringify({
        phone_challenge_id: phoneChallenge.challenge_id,
        phone_code: env.OTP_DEV_CODE,
        recovery_email_challenge_id: emailChallenge.challenge_id,
        recovery_email_code: env.OTP_DEV_CODE,
      }),
      headers: { "Content-Type": "application/json" },
    });
    expect(duplicateRegisterResponse.status).toBe(401);
  });

  it("returns conflict when a recovery email belongs to another account", async () => {
    const phoneChallengeResponse = await app.request("/v1/auth/otp/request", {
      method: "POST",
      body: JSON.stringify({ phone: duplicateEmailLocalPhone, surface: "operator", purpose: "operator_login" }),
      headers: { "Content-Type": "application/json" },
    });
    const phoneChallenge = (await phoneChallengeResponse.json()) as { challenge_id: string };

    const emailChallengeResponse = await app.request("/v1/auth/email/request", {
      method: "POST",
      body: JSON.stringify({ email: recoveryEmail, surface: "operator", purpose: "operator_recovery" }),
      headers: { "Content-Type": "application/json" },
    });
    const emailChallenge = (await emailChallengeResponse.json()) as { challenge_id: string };

    const registerResponse = await app.request("/v1/auth/operator/register", {
      method: "POST",
      body: JSON.stringify({
        phone_challenge_id: phoneChallenge.challenge_id,
        phone_code: env.OTP_DEV_CODE,
        recovery_email_challenge_id: emailChallenge.challenge_id,
        recovery_email_code: env.OTP_DEV_CODE,
      }),
      headers: { "Content-Type": "application/json" },
    });

    expect(registerResponse.status).toBe(409);
    await expect(registerResponse.json()).resolves.toMatchObject({
      error: {
        code: "conflict",
        message: "Recovery email is already attached to another account",
      },
    });
  });

  it("creates and lists an owner clinic shell", async () => {
    const createResponse = await app.request("/v1/operator/clinics", {
      method: "POST",
      body: JSON.stringify({ display_name: "Flow One Clinic", slug: clinicSlug }),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
    });

    expect(createResponse.status).toBe(201);
    const created = (await createResponse.json()) as { clinic: { tenant_id: string; slug: string; role_key: string } };
    tenantId = created.clinic.tenant_id;

    expect(created.clinic).toMatchObject({ slug: clinicSlug, role_key: "owner" });

    const listResponse = await app.request("/v1/operator/clinics", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    expect(listResponse.status).toBe(200);
    await expect(listResponse.json()).resolves.toMatchObject({
      clinics: [{ tenant_id: tenantId, slug: clinicSlug, role_key: "owner" }],
    });
  });
});

function uniqueEgyptianPhone() {
  const numericSuffix = randomUUID().replace(/\D/g, "").padEnd(8, "0").slice(0, 8);
  return `+2010${numericSuffix}`;
}

function toArabicIndic(text: string) {
  const digits = ["٠", "١", "٢", "٣", "٤", "٥", "٦", "٧", "٨", "٩"];
  return text.replace(/\d/g, (digit) => digits[Number(digit)]!);
}

async function deleteTenant(pool: pg.Pool, removedTenantId: string) {
  await pool.query("begin");

  try {
    await pool.query("select set_config('app.tenant_id', $1, true)", [removedTenantId]);
    await pool.query("delete from tenants where id = $1", [removedTenantId]);
    await pool.query("commit");
  } catch (error) {
    await pool.query("rollback");
    throw error;
  }
}
