import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url(),
  DATABASE_RUNTIME_ROLE: z.string().min(1).default("app_runtime"),
  JWT_SECRET: z.string().min(16),
  OTP_DEV_CODE: z.string().regex(/^\d{6}$/).default("123456"),
  // Slice 3 — the explicit dev/test OTP escape hatch. When true, the OTP verifiers
  // ALSO accept the static OTP_DEV_CODE (alongside the real per-message code), and
  // /auth/otp/request echoes the real generated code back in `delivery.dev_code`.
  // The PRIMARY code is always a fresh random per-message OTP delivered through the
  // WhatsApp provider; this flag only governs the dev conveniences. Default true so
  // existing QA/dev/CI (the documented `123456`) keep working without config; the
  // real-production cutover sets it false (then only the delivered code verifies and
  // no code is ever echoed). index.ts emits a loud boot warning if it is true under
  // NODE_ENV=production. Deliberately decoupled from NODE_ENV so the posture is
  // explicit, not inferred.
  OTP_ALLOW_DEV_CODE: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),

  // --- WhatsApp delivery (Slice 2) ---
  // The provider that the notifications.whatsapp worker delivers through. This is
  // the ONLY switch the business flows are blind to — they create provider-neutral
  // notification intents; the provider layer translates each intent to the wire
  // format of the selected provider.
  //   ledger         — in-process simulate, no network. Default; keeps the test
  //                    suite and a worker-less local boot fully offline.
  //   simulator_http — POST to the standalone WhatsApp Simulator (Meta-compatible
  //                    dev replacement). Real HTTP, never a real WhatsApp message.
  //   meta           — Meta WhatsApp Cloud API. PREPARED, not active: constructing
  //                    it requires the META_WHATSAPP_* config and it does not send
  //                    in Slice 2 (no network). Real sending lands in a later slice
  //                    on explicit approval.
  // (Supersedes the old WHATSAPP_DELIVERY_MODE=ledger|live, which was never branched
  //  on. Zod strips unknown keys, so an env that still sets the old var is harmless.)
  WHATSAPP_PROVIDER: z.enum(["ledger", "simulator_http", "meta"]).default("ledger"),
  WHATSAPP_SIMULATOR_BASE_URL: z.string().url().default("http://localhost:4000"),

  // Public consumer-site origin used to build patient-facing deep links
  // (manage: /m/<token>, waitlist accept: /w/<token>) for message variables.
  // Dev default only — production MUST set its real origin (e.g. https://3yadti.com).
  PUBLIC_PATIENT_BASE_URL: z.string().url().default("http://localhost:3000"),

  // Public OPERATOR-app origin used to build staff-facing deep links — today the
  // team-invite link (the invitee opens the operator clinic switcher, logs in with
  // phone+OTP, and accepts the pending-invitation card — OPR-02). Kept distinct
  // from the patient origin because the operator app is a separate subdomain.
  // Dev default only — production MUST set its real origin (e.g. https://app.3yadti.com).
  PUBLIC_OPERATOR_BASE_URL: z.string().url().default("http://localhost:3001"),

  // --- Meta WhatsApp Cloud API readiness (Slice 2 prepares; does not call) ---
  // All optional so the app boots without them. assertMetaConfig() (src/whatsapp/
  // meta-config.ts) is the single gate that requires the credential set, and it is
  // only invoked when WHATSAPP_PROVIDER=meta. Never commit real values; never log them.
  META_WHATSAPP_API_VERSION: z.string().min(1).default("v21.0"),
  META_WHATSAPP_PHONE_NUMBER_ID: z.string().min(1).optional(),
  META_WHATSAPP_BUSINESS_ACCOUNT_ID: z.string().min(1).optional(),
  META_WHATSAPP_ACCESS_TOKEN: z.string().min(1).optional(),
  META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: z.string().min(1).optional(),
  // Used later to validate the X-Hub-Signature-256 on inbound Meta status webhooks.
  META_WHATSAPP_APP_SECRET: z.string().min(1).optional(),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return envSchema.parse(source);
}
