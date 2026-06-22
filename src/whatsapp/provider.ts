/**
 * WhatsApp provider abstraction (Slice 2).
 *
 * The backend is designed Meta-first: business flows create provider-neutral
 * notification intents (a `notification_messages` row), and THIS layer translates
 * each intent into the wire format of the selected provider. The standalone
 * simulator is just a Meta-compatible dev provider — nothing in the business flows
 * or in these types is simulator-specific.
 */

/**
 * Stable internal template keys. These are the contract the business flows emit
 * and never change when we swap providers. Each provider maps them to its own
 * template identifiers (see templates.ts).
 */
export type InternalTemplateKey =
  // --- Patient-service (wired to notifications.whatsapp today) ---
  | "booking_otp"
  | "booking_confirmation"
  | "appointment_cancelled"
  | "appointment_cancelled_clinic"
  | "appointment_reassigned"
  | "appointment_rescheduled"
  | "appointment_delayed"
  | "review_thanks"
  | "waitlist_offer"
  // --- Auth / account / team (contracts PREPARED; not yet enqueued). The flows
  // exist in code but currently only mint OTP challenges / create accounts — they
  // produce no outbound message yet. Provider mapping + resolver are ready so the
  // wiring (Slice 3 real-OTP path / a product decision for invites) is fill-in-
  // the-blanks, not a redesign. See docs/15. ---
  | "login_otp"
  | "phone_change_otp"
  | "erasure_otp"
  | "hot_action_otp"
  | "team_invite";

export type MessageLocale = "ar" | "en";

/**
 * A fully-resolved, provider-neutral outbound message. The delivery layer builds
 * this from a notification intent (resolving template variables from the domain);
 * each provider serialises it to its own transport.
 */
export interface OutboundMessage {
  tenantId: string;
  /** Clinic identifier for provider-side filtering. Clinic == tenant in this model. */
  clinicId: string;
  recipientPhone: string;
  templateKey: InternalTemplateKey;
  locale: MessageLocale;
  /** Business category: otp | service | patient_touch (informational for the provider). */
  category: string;
  /** Template parameters by stable name (e.g. doctorName, time, manageUrl, otpCode). */
  variables: Record<string, string>;
  /** Flow 9 credit cost (0 for OTP/auth). */
  creditCost: number;
  /** Stable dedupe key — the notification_messages.id. */
  idempotencyKey: string;
  /** True for authentication/OTP templates — codes must be redacted in logs/storage. */
  isOtp: boolean;
}

export interface SendResult {
  /** The provider's message id, when it returns one (null for the in-process ledger). */
  providerMessageId: string | null;
  /** Provider-reported status, e.g. simulated | sent | accepted. */
  status: string;
  /** Raw provider response — REDACT before persisting/logging (see redact.ts). */
  raw: unknown;
}

export interface WhatsAppProvider {
  /** Stable provider name persisted alongside the ledger row (ledger | simulator_http | meta). */
  readonly name: string;
  send(message: OutboundMessage): Promise<SendResult>;
}

/**
 * Transient failure (network down, 5xx, timeout). The worker re-throws so pg-boss
 * retries; nothing is persisted and no credit is debited. Because the idempotency
 * key is the message id, a retried send is safe (the provider de-dupes).
 */
export class ProviderUnavailableError extends Error {
  readonly retryable = true;
  override readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "ProviderUnavailableError";
    this.cause = cause;
  }
}

/**
 * Permanent failure (rejected payload, unknown template, malformed response).
 * The worker marks the message failed and does NOT debit — retrying won't help.
 */
export class ProviderRejectedError extends Error {
  readonly retryable = false;
  readonly detail?: unknown;
  constructor(message: string, detail?: unknown) {
    super(message);
    this.name = "ProviderRejectedError";
    this.detail = detail;
  }
}
