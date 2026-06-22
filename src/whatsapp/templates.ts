import type { InternalTemplateKey } from "./provider.js";

/**
 * The provider-mapping layer. Internal template keys are stable; each provider
 * maps them to its own template identifier. This single map is the source of truth
 * for BOTH the dev simulator and (later) Meta — switching providers never touches
 * business flows.
 *
 * `simulatorKey` must be a key registered in whatsapp_simulator/templates.js.
 * `metaTemplateName` is the Meta Cloud API template to create/approve in the WABA
 * (documented in docs/15). `requiredVars` mirror the target template's parameters
 * so the resolver knows what to assemble.
 */
export interface ProviderTemplateMapping {
  simulatorKey: string;
  metaTemplateName: string;
  metaLanguage: string;
  isOtp: boolean;
  /**
   * The WhatsApp/Meta template category this maps to. Drives how Meta classifies
   * + prices the template (authentication = OTP, utility = transactional,
   * marketing = promotional). `platform` is internal (founder/admin), not a
   * customer-facing WhatsApp category. NOTE: this is the provider classification,
   * distinct from the internal notification_messages.category which drives the
   * credit weight (creditWeightFor).
   */
  category: "authentication" | "utility" | "marketing" | "platform";
  requiredVars: string[];
  /** True where no exact provider template exists yet — mapped to the nearest one. */
  approximate?: boolean;
}

export const TEMPLATE_MAP: Record<InternalTemplateKey, ProviderTemplateMapping> = {
  // ── Patient-service (ACTIVE — wired to notifications.whatsapp) ──────────────
  booking_otp: {
    simulatorKey: "booking_otp",
    metaTemplateName: "booking_otp",
    metaLanguage: "ar",
    isOtp: true,
    category: "authentication",
    requiredVars: ["otpCode"],
  },
  booking_confirmation: {
    simulatorKey: "booking_confirmation",
    metaTemplateName: "booking_confirmation",
    metaLanguage: "ar",
    isOtp: false,
    category: "utility",
    requiredVars: ["doctorName", "time", "manageUrl"],
  },
  appointment_cancelled: {
    simulatorKey: "appointment_cancelled",
    metaTemplateName: "appointment_cancelled",
    metaLanguage: "ar",
    isOtp: false,
    category: "utility",
    requiredVars: ["doctorName", "time"],
  },
  // Operator-initiated cancel — same patient-facing message as a self-cancel.
  appointment_cancelled_clinic: {
    simulatorKey: "appointment_cancelled",
    metaTemplateName: "appointment_cancelled",
    metaLanguage: "ar",
    isOtp: false,
    category: "utility",
    requiredVars: ["doctorName", "time"],
  },
  // Operator reassign to another doctor. No dedicated simulator/Meta template yet;
  // mapped to the cancellation notice in dev. A dedicated Meta template is listed
  // in docs/15 as still-needed. Approximate — dev only.
  appointment_reassigned: {
    simulatorKey: "appointment_cancelled",
    metaTemplateName: "appointment_reassigned",
    metaLanguage: "ar",
    isOtp: false,
    category: "utility",
    requiredVars: ["doctorName", "time"],
    approximate: true,
  },
  appointment_rescheduled: {
    simulatorKey: "appointment_rescheduled",
    metaTemplateName: "appointment_rescheduled",
    metaLanguage: "ar",
    isOtp: false,
    category: "utility",
    requiredVars: ["doctorName", "oldTime", "newTime", "manageUrl"],
  },
  appointment_delayed: {
    simulatorKey: "appointment_delayed",
    metaTemplateName: "appointment_delayed",
    metaLanguage: "ar",
    isOtp: false,
    category: "utility",
    requiredVars: ["doctorName", "delayMinutes"],
  },
  // The simulator classifies review_thanks as `marketing`; Meta would too (it is a
  // non-transactional "thanks for visiting" nudge). Credit weight today is still 1
  // (utility-billed: creditWeightFor only charges 15 for keys starting "marketing").
  review_thanks: {
    simulatorKey: "review_thanks",
    metaTemplateName: "review_thanks",
    metaLanguage: "ar",
    isOtp: false,
    category: "marketing",
    requiredVars: ["patientName", "doctorName"],
  },
  waitlist_offer: {
    simulatorKey: "waitlist_offer",
    metaTemplateName: "waitlist_offer",
    metaLanguage: "ar",
    isOtp: false,
    category: "utility",
    requiredVars: ["doctorName", "time", "acceptUrl"],
  },

  // ── Auth / account / team (PREPARED — flows exist, NOT yet enqueued) ────────
  // Generic phone-login OTP (operator + patient login share one message). Wiring
  // the actual send is the Slice 3 "real OTP path" (real per-message code +
  // tenant-scoping for pre-auth flows). Resolver reads otpCode from the payload,
  // falling back to OTP_DEV_CODE.
  login_otp: {
    simulatorKey: "otp_login",
    metaTemplateName: "login_otp",
    metaLanguage: "ar",
    isOtp: true,
    category: "authentication",
    requiredVars: ["otpCode"],
  },
  // Double-OTP phone change (patient self, operator self, operator-assisted).
  phone_change_otp: {
    simulatorKey: "phone_change_otp",
    metaTemplateName: "phone_change_otp",
    metaLanguage: "ar",
    isOtp: true,
    category: "authentication",
    requiredVars: ["otpCode"],
  },
  // Account erasure confirmation OTP (patient self + operator-assisted).
  erasure_otp: {
    simulatorKey: "erasure_otp",
    metaTemplateName: "erasure_otp",
    metaLanguage: "ar",
    isOtp: true,
    category: "authentication",
    requiredVars: ["otpCode"],
  },
  // Owner step-up OTP for the hot actions (cancel subscription / toggle auto-pay /
  // data export). There is no dedicated hot-action OTP-code template in the
  // simulator, so dev reuses the generic `otp_login` code template (approximate);
  // Meta needs a dedicated `hot_action_otp` authentication template. (The
  // simulator's `subscription_hot_action` template is a NOTIFICATION-style message
  // — clinicName + actionRequired — which fits a FUTURE billing grace/floor
  // warning, not this OTP-code step-up. See docs/15.)
  hot_action_otp: {
    simulatorKey: "otp_login",
    metaTemplateName: "hot_action_otp",
    metaLanguage: "ar",
    isOtp: true,
    category: "authentication",
    requiredVars: ["otpCode"],
    approximate: true,
  },
  // Team/practitioner invite — WIRED. operator/team.ts inviteMember now records +
  // enqueues this on every invite (scoped to the inviting clinic). `inviteUrl` is a
  // no-token deep link to the operator clinic switcher (PUBLIC_OPERATOR_BASE_URL);
  // the invitee logs in with phone+OTP and accepts the pending-invitation card
  // (OPR-02). `inviteeName` personalizes the greeting. Utility-weight (1), gated by
  // the WhatsApp-automation paywall (Free → skipped, login is the fallback). See
  // docs/15. The Meta `team_invite` template must declare the same 3 body params.
  team_invite: {
    simulatorKey: "team_invite",
    metaTemplateName: "team_invite",
    metaLanguage: "ar",
    isOtp: false,
    category: "utility",
    requiredVars: ["inviteeName", "clinicName", "inviteUrl"],
  },
};

export function getTemplateMapping(key: string): ProviderTemplateMapping | undefined {
  return (TEMPLATE_MAP as Record<string, ProviderTemplateMapping>)[key];
}

export function isInternalTemplateKey(key: string): key is InternalTemplateKey {
  return Object.prototype.hasOwnProperty.call(TEMPLATE_MAP, key);
}
