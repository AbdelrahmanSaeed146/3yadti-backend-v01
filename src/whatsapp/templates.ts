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
  requiredVars: string[];
  /** True where no exact provider template exists yet — mapped to the nearest one. */
  approximate?: boolean;
}

export const TEMPLATE_MAP: Record<InternalTemplateKey, ProviderTemplateMapping> = {
  booking_otp: {
    simulatorKey: "booking_otp",
    metaTemplateName: "booking_otp",
    metaLanguage: "ar",
    isOtp: true,
    requiredVars: ["otpCode"],
  },
  booking_confirmation: {
    simulatorKey: "booking_confirmation",
    metaTemplateName: "booking_confirmation",
    metaLanguage: "ar",
    isOtp: false,
    requiredVars: ["doctorName", "time", "manageUrl"],
  },
  appointment_cancelled: {
    simulatorKey: "appointment_cancelled",
    metaTemplateName: "appointment_cancelled",
    metaLanguage: "ar",
    isOtp: false,
    requiredVars: ["doctorName", "time"],
  },
  // Operator-initiated cancel — same patient-facing message as a self-cancel.
  appointment_cancelled_clinic: {
    simulatorKey: "appointment_cancelled",
    metaTemplateName: "appointment_cancelled",
    metaLanguage: "ar",
    isOtp: false,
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
    requiredVars: ["doctorName", "time"],
    approximate: true,
  },
  appointment_rescheduled: {
    simulatorKey: "appointment_rescheduled",
    metaTemplateName: "appointment_rescheduled",
    metaLanguage: "ar",
    isOtp: false,
    requiredVars: ["doctorName", "oldTime", "newTime", "manageUrl"],
  },
  appointment_delayed: {
    simulatorKey: "appointment_delayed",
    metaTemplateName: "appointment_delayed",
    metaLanguage: "ar",
    isOtp: false,
    requiredVars: ["doctorName", "delayMinutes"],
  },
  review_thanks: {
    simulatorKey: "review_thanks",
    metaTemplateName: "review_thanks",
    metaLanguage: "ar",
    isOtp: false,
    requiredVars: ["patientName", "doctorName"],
  },
  waitlist_offer: {
    simulatorKey: "waitlist_offer",
    metaTemplateName: "waitlist_offer",
    metaLanguage: "ar",
    isOtp: false,
    requiredVars: ["doctorName", "time", "acceptUrl"],
  },
};

export function getTemplateMapping(key: string): ProviderTemplateMapping | undefined {
  return (TEMPLATE_MAP as Record<string, ProviderTemplateMapping>)[key];
}

export function isInternalTemplateKey(key: string): key is InternalTemplateKey {
  return Object.prototype.hasOwnProperty.call(TEMPLATE_MAP, key);
}
