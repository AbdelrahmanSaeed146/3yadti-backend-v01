import { randomUUID } from "node:crypto";

import "dotenv/config";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  otpCodeMatches,
  otpHash,
  requestHotActionOtp,
  requestOtp,
  verifyHotActionOtp,
  verifyOtp,
} from "../src/auth/service.js";
import { requestBookingOtp, verifyBookingOtp } from "../src/booking/otp.js";
import { loadEnv, type Env } from "../src/config/env.js";
import { createDb, type Db } from "../src/db/client.js";
import { AUTH_OTP_SCOPE, generateOtpCode, sendAuthOtp } from "../src/whatsapp/auth-otp.js";
import { ProviderRejectedError, type OutboundMessage, type SendResult, type WhatsAppProvider } from "../src/whatsapp/provider.js";

/**
 * Slice 3 — the real-OTP path. Unit coverage (no DB/network) for code generation,
 * hashing, the dev-code flag, the synchronous provider send, and provider-failure
 * swallowing; DB coverage proving the raw code never lands in notification_messages
 * or whatsapp_ledger, that auth OTP never debits a clinic, and that the real code
 * verifies (with the dev code accepted only while OTP_ALLOW_DEV_CODE is on).
 */

const databaseUrl = process.env.DATABASE_URL;
const jwtSecret = process.env.JWT_SECRET;
const describeWithDb = databaseUrl && jwtSecret ? describe : describe.skip;

function unitEnv(overrides: Record<string, string> = {}): Env {
  return loadEnv({
    DATABASE_URL: "postgres://localhost:5432/test",
    JWT_SECRET: "test-secret-please-1234",
    ...overrides,
  });
}

/** A provider that records every OutboundMessage it is asked to send. */
function captureProvider(): { provider: WhatsAppProvider; sent: OutboundMessage[] } {
  const sent: OutboundMessage[] = [];
  const provider: WhatsAppProvider = {
    name: "capture",
    async send(message: OutboundMessage): Promise<SendResult> {
      sent.push(message);
      return { providerMessageId: "capture-1", status: "simulated", raw: { ok: true } };
    },
  };
  return { provider, sent };
}

describe("generateOtpCode", () => {
  it("is always 6 ASCII digits", () => {
    for (let i = 0; i < 200; i += 1) {
      expect(generateOtpCode()).toMatch(/^\d{6}$/);
    }
  });

  it("varies across calls (not a constant)", () => {
    const codes = new Set(Array.from({ length: 50 }, () => generateOtpCode()));
    expect(codes.size).toBeGreaterThan(1);
  });
});

describe("otpCodeMatches — verification + dev-code flag", () => {
  const challenge = { id: randomUUID(), phoneE164: "+201000000001", purpose: "operator_login", codeHash: "" };
  const realCode = "481923";

  function withRealHash(env: Env) {
    return { ...challenge, codeHash: otpHash(env.JWT_SECRET, challenge.id, challenge.phoneE164, challenge.purpose, realCode) };
  }

  it("accepts the real per-message code", () => {
    const env = unitEnv();
    expect(otpCodeMatches(env, withRealHash(env), realCode)).toBe(true);
  });

  it("rejects a wrong code", () => {
    const env = unitEnv();
    expect(otpCodeMatches(env, withRealHash(env), "000000")).toBe(false);
  });

  it("accepts the static dev code when OTP_ALLOW_DEV_CODE=true", () => {
    const env = unitEnv({ OTP_ALLOW_DEV_CODE: "true" });
    expect(otpCodeMatches(env, withRealHash(env), env.OTP_DEV_CODE)).toBe(true);
  });

  it("rejects the static dev code when OTP_ALLOW_DEV_CODE=false (real code still works)", () => {
    const env = unitEnv({ OTP_ALLOW_DEV_CODE: "false" });
    expect(otpCodeMatches(env, withRealHash(env), env.OTP_DEV_CODE)).toBe(false);
    expect(otpCodeMatches(env, withRealHash(env), realCode)).toBe(true);
  });
});

describe("sendAuthOtp — platform-scoped, never billed, best-effort", () => {
  it("builds a platform-scoped OTP OutboundMessage and sends it through the provider", async () => {
    const env = unitEnv();
    const { provider, sent } = captureProvider();
    await sendAuthOtp(env, { templateKey: "login_otp", recipientPhone: "+201234567890", code: "654321", challengeId: "ch-1" }, { provider });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      tenantId: AUTH_OTP_SCOPE,
      clinicId: AUTH_OTP_SCOPE,
      recipientPhone: "+201234567890",
      templateKey: "login_otp",
      category: "authentication",
      variables: { otpCode: "654321" },
      creditCost: 0,
      idempotencyKey: "ch-1",
      isOtp: true,
    });
    expect(AUTH_OTP_SCOPE).toBe("platform:auth");
  });

  it("swallows a provider failure (never throws to the caller)", async () => {
    const env = unitEnv();
    const provider: WhatsAppProvider = {
      name: "boom",
      async send() {
        throw new ProviderRejectedError("nope");
      },
    };
    await expect(sendAuthOtp(env, { templateKey: "login_otp", recipientPhone: "+201234567890", code: "111111", challengeId: "ch-2" }, { provider })).resolves.toBeUndefined();
  });

  it("delivers the raw code through the simulator_http provider (POST /messages payload)", async () => {
    let body: { templateKey?: string; payload?: { otpCode?: string }; recipientPhone?: string } | null = null;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ id: "sim-otp-1", status: "simulated" }), { status: 201, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const env = unitEnv({ WHATSAPP_PROVIDER: "simulator_http", WHATSAPP_SIMULATOR_BASE_URL: "http://sim:4000" });

    await sendAuthOtp(env, { templateKey: "login_otp", recipientPhone: "+201112223334", code: "246810", challengeId: "ch-3" }, { fetchImpl });

    expect(body!.templateKey).toBe("otp_login"); // login_otp → simulator key otp_login
    expect(body!.payload!.otpCode).toBe("246810"); // the real code reaches the provider
    expect(body!.recipientPhone).toBe("+201112223334");
  });
});

describeWithDb("real-OTP path against the database", () => {
  let env: Env;
  let db: Db;
  let pool: pg.Pool;
  const usedPhones: string[] = [];

  function freshPhone(): string {
    const suffix = randomUUID().replace(/\D/g, "").padEnd(9, "0").slice(0, 9);
    const phone = `+2010${suffix.slice(0, 8)}`;
    usedPhones.push(phone);
    return phone;
  }

  async function notificationCount(phone: string, templateKey?: string): Promise<number> {
    const sql = templateKey
      ? "select count(*)::int as n from notification_messages where recipient_phone = $1 and template_key = $2"
      : "select count(*)::int as n from notification_messages where recipient_phone = $1";
    const params = templateKey ? [phone, templateKey] : [phone];
    const res = await pool.query(sql, params);
    return (res.rows[0] as { n: number }).n;
  }

  beforeAll(() => {
    env = loadEnv();
    const database = createDb(env.DATABASE_URL, { runtimeRole: env.DATABASE_RUNTIME_ROLE });
    db = database.db;
    pool = database.pool;
  });

  afterAll(async () => {
    if (usedPhones.length > 0) {
      await pool.query("delete from users where id in (select user_id from user_phones where phone_e164 = any($1::text[]))", [usedPhones]);
      await pool.query("delete from otp_challenges where phone_e164 = any($1::text[])", [usedPhones]);
    }
    await pool.end();
  });

  it("login OTP: real code delivered, no notification/ledger row, no debit, real code verifies", async () => {
    const phone = freshPhone();
    const { provider, sent } = captureProvider();

    const challenge = await requestOtp(db, env, { phoneE164: phone, surface: "operator", purpose: "operator_login" }, { provider });

    // The raw code went to the provider, platform-scoped and free.
    expect(sent).toHaveLength(1);
    expect(sent[0]!.templateKey).toBe("login_otp");
    expect(sent[0]!.recipientPhone).toBe(phone);
    expect(sent[0]!.creditCost).toBe(0);
    expect(sent[0]!.isOtp).toBe(true);
    expect(sent[0]!.tenantId).toBe(AUTH_OTP_SCOPE);
    const realCode = sent[0]!.variables.otpCode!;
    expect(realCode).toMatch(/^\d{6}$/);

    // dev_code echoes the real code while the flag is on.
    expect(challenge.delivery.devCode).toBe(realCode);

    // No notification_messages row exists for an auth OTP (it never touches the queue).
    expect(await notificationCount(phone)).toBe(0);

    // The stored challenge holds only the HMAC — never the plaintext code.
    const row = await pool.query("select code_hash from otp_challenges where id = $1", [challenge.challengeId]);
    const storedHash = (row.rows[0] as { code_hash: string }).code_hash;
    expect(storedHash).not.toBe(realCode);
    expect(storedHash).toBe(otpHash(env.JWT_SECRET, challenge.challengeId, phone, "operator_login", realCode));

    // No whatsapp_ledger row references the platform sentinel (it is not even a uuid).
    const ledger = await pool.query("select count(*)::int as n from whatsapp_ledger where recipient_phone = $1", [phone]);
    expect((ledger.rows[0] as { n: number }).n).toBe(0);

    // The REAL code verifies and issues a session.
    const session = await verifyOtp(db, env, { challengeId: challenge.challengeId, code: realCode, surface: "operator" });
    expect(session.accessToken).toBeTruthy();
  });

  it("login OTP with OTP_ALLOW_DEV_CODE=false: only the real code verifies, no dev_code echoed", async () => {
    const strictEnv = loadEnv({ ...process.env, OTP_ALLOW_DEV_CODE: "false" } as NodeJS.ProcessEnv);
    const phone = freshPhone();
    const { provider, sent } = captureProvider();

    const challenge = await requestOtp(db, strictEnv, { phoneE164: phone, surface: "operator", purpose: "operator_login" }, { provider });
    const realCode = sent[0]!.variables.otpCode!;

    // No code is ever echoed in the response when the flag is off.
    expect(challenge.delivery.devCode).toBeUndefined();

    // The static dev code is rejected; the real code is accepted.
    await expect(verifyOtp(db, strictEnv, { challengeId: challenge.challengeId, code: strictEnv.OTP_DEV_CODE, surface: "operator" })).rejects.toMatchObject({ status: 401 });
    const session = await verifyOtp(db, strictEnv, { challengeId: challenge.challengeId, code: realCode, surface: "operator" });
    expect(session.accessToken).toBeTruthy();
  });

  it("booking OTP: real code delivered, NO booking_otp notification row, real code verifies", async () => {
    const phone = freshPhone();
    const { provider, sent } = captureProvider();

    const challenge = await requestBookingOtp(db, env, phone, { provider });
    const realCode = sent[0]!.variables.otpCode!;

    expect(sent[0]!.templateKey).toBe("booking_otp");
    expect(sent[0]!.creditCost).toBe(0);
    expect(sent[0]!.isOtp).toBe(true);
    expect(realCode).toMatch(/^\d{6}$/);

    // The booking funnel no longer enqueues a booking_otp notification row.
    expect(await notificationCount(phone, "booking_otp")).toBe(0);
    expect(await notificationCount(phone)).toBe(0);

    // The real code verifies (and the static dev code still works via the flag).
    await expect(verifyBookingOtp(db, env, challenge.challengeId, realCode, phone)).resolves.toBeUndefined();
  });

  it("hot-action OTP: real code delivered, free, no notification row, real code verifies", async () => {
    const phone = freshPhone();
    const { provider, sent } = captureProvider();

    const challenge = await requestHotActionOtp(db, env, { phoneE164: phone, action: "cancel" }, { provider });
    const realCode = sent[0]!.variables.otpCode!;

    expect(sent[0]!.templateKey).toBe("hot_action_otp");
    expect(sent[0]!.creditCost).toBe(0);
    expect(await notificationCount(phone)).toBe(0);

    await expect(verifyHotActionOtp(db, env, { challengeId: challenge.challengeId, code: realCode, phoneE164: phone, action: "cancel" })).resolves.toBeUndefined();
  });
});
