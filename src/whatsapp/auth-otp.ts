import { randomInt } from "node:crypto";

import type { Env } from "../config/env.js";
import { createWhatsAppProvider } from "./factory.js";
import { type InternalTemplateKey, type MessageLocale, type OutboundMessage, type WhatsAppProvider } from "./provider.js";
import { describeForLog } from "./redact.js";

/**
 * Slice 3 — the real-OTP send path.
 *
 * Authentication OTP is NOT a clinic notification: it has no patient/appointment,
 * is never billed, and its code must never be persisted. So it deliberately does
 * NOT go through notification_messages / the notifications.whatsapp queue (which
 * would force a clinic tenant and require the plaintext code to be stored for the
 * worker). Instead this builds a provider-neutral OutboundMessage in memory and
 * sends it SYNCHRONOUSLY through the same provider abstraction the rest of the
 * system uses (ledger | simulator_http | meta). The raw code lives only here, in
 * the outbound message, and in the simulator inbox — never in any DB row or log.
 *
 * Scope: tenantId/clinicId are the `platform:auth` sentinel — provider-side labels
 * only, never a DB tenant id, never a wallet. creditCost is 0, so the worker's
 * debit path is irrelevant (this never reaches it). This is the "clean platform/
 * auth-scoped send path, not a fake tenant hack" the product asked for.
 */

/** Sentinel tenant/clinic label for auth OTP. Never a real tenant id; never billed. */
export const AUTH_OTP_SCOPE = "platform:auth";

/** A fresh, cryptographically-random 6-digit OTP code. */
export function generateOtpCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export interface SendAuthOtpInput {
  /** One of the authentication template keys (login_otp / booking_otp / phone_change_otp / erasure_otp / hot_action_otp). */
  templateKey: InternalTemplateKey;
  recipientPhone: string;
  /** The raw per-message code. Delivered to the provider; never persisted/logged. */
  code: string;
  /** Dedupe key — the otp_challenges id, so a retried send de-dupes provider-side. */
  challengeId: string;
  /** Message locale. Auth OTP has no tenant to read a locale from; defaults to Arabic. */
  locale?: MessageLocale;
}

export interface SendAuthOtpDeps {
  /** Inject a provider (tests). Defaults to the env-selected provider. */
  provider?: WhatsAppProvider;
  /** Inject fetch for the simulator_http provider (tests). */
  fetchImpl?: typeof globalThis.fetch;
}

/**
 * Deliver one auth OTP, best-effort. A provider failure is logged (redacted) and
 * swallowed — it must never break the auth request itself (the challenge is already
 * recorded, and dev verification still works). In a future real-Meta production this
 * is where a delivery failure would instead surface to the caller / allow a resend.
 */
export async function sendAuthOtp(env: Env, input: SendAuthOtpInput, deps: SendAuthOtpDeps = {}): Promise<void> {
  const provider = deps.provider ?? createWhatsAppProvider(env, { fetchImpl: deps.fetchImpl });

  const message: OutboundMessage = {
    tenantId: AUTH_OTP_SCOPE,
    clinicId: AUTH_OTP_SCOPE,
    recipientPhone: input.recipientPhone,
    templateKey: input.templateKey,
    locale: input.locale ?? "ar",
    category: "authentication",
    variables: { otpCode: input.code },
    creditCost: 0,
    idempotencyKey: input.challengeId,
    isOtp: true,
  };

  try {
    await provider.send(message);
  } catch {
    // Redacted one-liner only — never the code, the rendered body, or the error
    // detail (a ProviderRejectedError may echo the request back).
    console.warn(`${describeForLog({ templateKey: message.templateKey, provider: provider.name, isOtp: true })} send failed`);
  }
}
