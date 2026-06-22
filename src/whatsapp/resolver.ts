import { eq } from "drizzle-orm";

import { hashOpaqueToken } from "../booking/tokens.js";
import type { Env } from "../config/env.js";
import { appointmentHolds, appointments, doctors, patients, tenants, waitlistOffers } from "../db/schema.js";
import type { DbTransaction } from "../db/tenant.js";
import { ProviderRejectedError, type InternalTemplateKey, type MessageLocale, type OutboundMessage } from "./provider.js";
import { getTemplateMapping } from "./templates.js";

/**
 * Provider-AGNOSTIC translation of a notification intent into a fully-resolved
 * OutboundMessage. This is the layer the user asked for: business flows emit a
 * neutral intent (a notification_messages row); here we assemble the template
 * variables every real provider needs (doctorName, time, manage/accept links,
 * etc.) by reading the domain inside the clinic's tenant transaction. Both the
 * simulator and Meta consume the identical variable set.
 *
 * The simulator validates only that each required KEY is present (not truthy), so
 * non-empty fallbacks keep a message renderable even if a lookup comes up empty —
 * we never block a send on a missing display value.
 */

/** The notification_messages fields the resolver needs. */
export interface NotificationRow {
  id: string;
  tenantId: string;
  appointmentId: string | null;
  patientId: string | null;
  recipientPhone: string;
  templateKey: string;
  category: string;
  creditCost: number;
  payload: Record<string, unknown>;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function localeFor(tenantLocale: string | undefined): MessageLocale {
  return tenantLocale && tenantLocale.toLowerCase().startsWith("en") ? "en" : "ar";
}

function formatWhen(date: Date, timezone: string, locale: MessageLocale): string {
  try {
    return new Intl.DateTimeFormat(locale === "en" ? "en-US" : "ar-EG", {
      timeZone: timezone,
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function formatMaybeIso(value: unknown, timezone: string, locale: MessageLocale): string | undefined {
  const raw = str(value);
  if (!raw) return undefined;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? raw : formatWhen(date, timezone, locale);
}

function manageUrlFrom(env: Env, payload: Record<string, unknown>): string {
  const token = str(payload.manageToken);
  return token ? `${env.PUBLIC_PATIENT_BASE_URL}/m/${token}` : env.PUBLIC_PATIENT_BASE_URL;
}

function acceptUrlFrom(env: Env, payload: Record<string, unknown>): string {
  const token = str(payload.offerToken);
  return token ? `${env.PUBLIC_PATIENT_BASE_URL}/w/${token}` : env.PUBLIC_PATIENT_BASE_URL;
}

async function appointmentContext(
  tx: DbTransaction,
  appointmentId: string | null,
): Promise<{ doctorName: string; startsAt: Date } | null> {
  if (!appointmentId) return null;
  const rows = await tx
    .select({ doctorName: doctors.displayName, startsAt: appointments.startsAt })
    .from(appointments)
    .innerJoin(doctors, eq(doctors.id, appointments.doctorId))
    .where(eq(appointments.id, appointmentId))
    .limit(1);
  return rows[0] ?? null;
}

async function patientName(tx: DbTransaction, patientId: string | null): Promise<string | null> {
  if (!patientId) return null;
  const rows = await tx.select({ displayName: patients.displayName }).from(patients).where(eq(patients.id, patientId)).limit(1);
  return rows[0]?.displayName ?? null;
}

async function waitlistContext(
  tx: DbTransaction,
  env: Env,
  offerToken: string | undefined,
): Promise<{ doctorName: string; startsAt: Date } | null> {
  if (!offerToken) return null;
  const tokenHash = hashOpaqueToken(env.JWT_SECRET, offerToken);
  const offer = await tx
    .select({ holdId: waitlistOffers.appointmentHoldId })
    .from(waitlistOffers)
    .where(eq(waitlistOffers.tokenHash, tokenHash))
    .limit(1);
  const holdId = offer[0]?.holdId;
  if (!holdId) return null;
  const hold = await tx
    .select({ doctorName: doctors.displayName, startsAt: appointmentHolds.startsAt })
    .from(appointmentHolds)
    .innerJoin(doctors, eq(doctors.id, appointmentHolds.doctorId))
    .where(eq(appointmentHolds.id, holdId))
    .limit(1);
  return hold[0] ?? null;
}

export async function buildOutboundMessage(tx: DbTransaction, env: Env, row: NotificationRow): Promise<OutboundMessage> {
  const mapping = getTemplateMapping(row.templateKey);
  if (!mapping) {
    throw new ProviderRejectedError(`unknown_internal_template:${row.templateKey}`);
  }

  const tenantRows = await tx
    .select({ timezone: tenants.timezone, locale: tenants.locale, displayName: tenants.displayName })
    .from(tenants)
    .where(eq(tenants.id, row.tenantId))
    .limit(1);
  const timezone = tenantRows[0]?.timezone ?? "Africa/Cairo";
  const locale = localeFor(tenantRows[0]?.locale);
  const fallbackDoctor = locale === "en" ? "your doctor" : "طبيبك";
  const fallbackTime = locale === "en" ? "soon" : "قريبًا";
  const fallbackPatient = locale === "en" ? "there" : "عميلنا";
  const fallbackClinic = locale === "en" ? "the clinic" : "العيادة";
  const fallbackInvitee = locale === "en" ? "there" : "زميلنا";

  const key = row.templateKey as InternalTemplateKey;
  const variables: Record<string, string> = {};

  switch (key) {
    case "booking_otp":
    case "login_otp":
    case "phone_change_otp":
    case "erasure_otp":
    case "hot_action_otp": {
      // All OTP templates resolve identically: the code comes from the intent
      // payload, falling back to the always-on dev code. Threading the REAL
      // per-message code into the payload (and recording these auth intents at
      // all) is the Slice 3 "real OTP path" concern — today only booking_otp is
      // enqueued, and it carries no otpCode, so this falls back to OTP_DEV_CODE.
      variables.otpCode = str(row.payload.otpCode) ?? env.OTP_DEV_CODE;
      break;
    }
    case "booking_confirmation": {
      const ctx = await appointmentContext(tx, row.appointmentId);
      variables.doctorName = ctx?.doctorName ?? fallbackDoctor;
      variables.time = ctx ? formatWhen(ctx.startsAt, timezone, locale) : fallbackTime;
      variables.manageUrl = manageUrlFrom(env, row.payload);
      break;
    }
    case "appointment_cancelled":
    case "appointment_cancelled_clinic":
    case "appointment_reassigned": {
      const ctx = await appointmentContext(tx, row.appointmentId);
      variables.doctorName = ctx?.doctorName ?? fallbackDoctor;
      variables.time = ctx ? formatWhen(ctx.startsAt, timezone, locale) : fallbackTime;
      break;
    }
    case "appointment_rescheduled": {
      const ctx = await appointmentContext(tx, row.appointmentId);
      variables.doctorName = ctx?.doctorName ?? fallbackDoctor;
      // oldTime/newTime come from the intent payload (added at the reschedule
      // callsite — the one approved data-only addition); fall back to the row's
      // current time if absent.
      variables.oldTime = formatMaybeIso(row.payload.oldTime, timezone, locale) ?? (ctx ? formatWhen(ctx.startsAt, timezone, locale) : fallbackTime);
      variables.newTime = formatMaybeIso(row.payload.newTime, timezone, locale) ?? (ctx ? formatWhen(ctx.startsAt, timezone, locale) : fallbackTime);
      variables.manageUrl = manageUrlFrom(env, row.payload);
      break;
    }
    case "appointment_delayed": {
      const ctx = await appointmentContext(tx, row.appointmentId);
      variables.doctorName = ctx?.doctorName ?? fallbackDoctor;
      variables.delayMinutes = String(row.payload.delayMinutes ?? "");
      break;
    }
    case "review_thanks": {
      const ctx = await appointmentContext(tx, row.appointmentId);
      variables.doctorName = ctx?.doctorName ?? fallbackDoctor;
      variables.patientName = (await patientName(tx, row.patientId)) ?? fallbackPatient;
      break;
    }
    case "waitlist_offer": {
      const ctx = await waitlistContext(tx, env, str(row.payload.offerToken));
      variables.doctorName = ctx?.doctorName ?? fallbackDoctor;
      variables.time = ctx ? formatWhen(ctx.startsAt, timezone, locale) : fallbackTime;
      variables.acceptUrl = acceptUrlFrom(env, row.payload);
      break;
    }
    case "team_invite": {
      // Team/practitioner invite (WIRED — enqueued by operator/team.ts inviteMember).
      // clinicName from the inviting tenant; inviteeName from the intent payload
      // (the owner-entered name) for a personalized greeting; inviteUrl is the
      // no-token deep link to the OPERATOR clinic switcher — the invitee logs in
      // with phone+OTP and accepts the pending-invitation card (OPR-02). The link
      // origin is env-based (PUBLIC_OPERATOR_BASE_URL), never the patient origin.
      variables.clinicName = tenantRows[0]?.displayName ?? fallbackClinic;
      variables.inviteeName = str(row.payload.inviteeName) ?? fallbackInvitee;
      variables.inviteUrl = str(row.payload.inviteUrl) ?? `${env.PUBLIC_OPERATOR_BASE_URL.replace(/\/+$/, "")}/clinics`;
      break;
    }
    default: {
      // Defensive: a key in TEMPLATE_MAP but not handled above (or a non-internal
      // key that slipped through). Today only the 9 patient-service keys are
      // enqueued; the prepared auth/account/team keys resolve via the cases above
      // the moment their flows are wired to enqueue.
      throw new ProviderRejectedError(`unresolved_internal_template:${row.templateKey}`);
    }
  }

  return {
    tenantId: row.tenantId,
    clinicId: row.tenantId,
    recipientPhone: row.recipientPhone,
    templateKey: key,
    locale,
    category: row.category,
    variables,
    creditCost: row.creditCost,
    idempotencyKey: row.id,
    isOtp: mapping.isOtp,
  };
}
