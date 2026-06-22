import type { Env } from "../config/env.js";

/**
 * Resolved Meta WhatsApp Cloud API configuration. Assembled only when the provider
 * is `meta`. Secrets live in env, never in git, never in logs.
 */
export interface MetaConfig {
  apiVersion: string;
  phoneNumberId: string;
  businessAccountId: string;
  accessToken: string;
  webhookVerifyToken?: string | undefined;
  appSecret?: string | undefined;
}

export class MetaConfigError extends Error {
  readonly missing: string[];
  constructor(missing: string[]) {
    super(`Meta WhatsApp config incomplete — set: ${missing.join(", ")}`);
    this.name = "MetaConfigError";
    this.missing = missing;
  }
}

/** Which credential vars are still missing (used to gate construction + docs). */
export function missingMetaConfig(env: Env): string[] {
  const missing: string[] = [];
  if (!env.META_WHATSAPP_PHONE_NUMBER_ID) missing.push("META_WHATSAPP_PHONE_NUMBER_ID");
  if (!env.META_WHATSAPP_BUSINESS_ACCOUNT_ID) missing.push("META_WHATSAPP_BUSINESS_ACCOUNT_ID");
  if (!env.META_WHATSAPP_ACCESS_TOKEN) missing.push("META_WHATSAPP_ACCESS_TOKEN");
  return missing;
}

export function hasMetaConfig(env: Env): boolean {
  return missingMetaConfig(env).length === 0;
}

/**
 * The single gate. Throws MetaConfigError if the credential set is incomplete, so
 * `WHATSAPP_PROVIDER=meta` without credentials fails loudly at construction and
 * never silently degrades or calls Meta with empty creds.
 */
export function assertMetaConfig(env: Env): MetaConfig {
  const missing = missingMetaConfig(env);
  if (missing.length > 0) {
    throw new MetaConfigError(missing);
  }
  return {
    apiVersion: env.META_WHATSAPP_API_VERSION,
    phoneNumberId: env.META_WHATSAPP_PHONE_NUMBER_ID!,
    businessAccountId: env.META_WHATSAPP_BUSINESS_ACCOUNT_ID!,
    accessToken: env.META_WHATSAPP_ACCESS_TOKEN!,
    webhookVerifyToken: env.META_WHATSAPP_WEBHOOK_VERIFY_TOKEN,
    appSecret: env.META_WHATSAPP_APP_SECRET,
  };
}
