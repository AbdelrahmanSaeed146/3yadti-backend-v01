/**
 * Secret hygiene for WhatsApp delivery. OTP codes (and the rendered bodies that
 * embed them) must never be persisted to the ledger or written to logs. These
 * helpers redact before storage/logging; the provider still sends the real code.
 */

const SENSITIVE_KEYS = new Set(["otpcode", "otp_code", "code", "access_token", "accesstoken"]);
const SENSITIVE_BODY_KEYS = new Set(["renderedarabic", "renderedenglish", "body", "text"]);

function deepRedact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(deepRedact);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (SENSITIVE_KEYS.has(lower)) out[k] = "[REDACTED]";
      else if (SENSITIVE_BODY_KEYS.has(lower)) out[k] = "[REDACTED_OTP_BODY]";
      else out[k] = deepRedact(v);
    }
    return out;
  }
  return value;
}

/** Redact a provider response before persisting it to whatsapp_ledger.provider_payload. */
export function redactProviderRaw(raw: unknown, isOtp: boolean): unknown {
  if (!isOtp) return raw;
  return deepRedact(raw);
}

/** A log-safe one-liner describing a delivery without leaking codes or tokens. */
export function describeForLog(input: { templateKey: string; provider: string; status?: string; isOtp: boolean }): string {
  return `whatsapp ${input.provider} ${input.templateKey} status=${input.status ?? "?"}${input.isOtp ? " (otp redacted)" : ""}`;
}
