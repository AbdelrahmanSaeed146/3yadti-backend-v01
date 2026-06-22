import type { Env } from "../config/env.js";
import { assertMetaConfig, type MetaConfig } from "./meta-config.js";
import { ProviderRejectedError, type OutboundMessage, type SendResult, type WhatsAppProvider } from "./provider.js";
import { getTemplateMapping } from "./templates.js";

/**
 * The shape of a Meta Cloud API "template" message request. Kept so wiring the
 * real send later is fill-in-the-blanks, not a redesign.
 */
export interface MetaGraphRequest {
  url: string;
  headers: Record<string, string>;
  body: {
    messaging_product: "whatsapp";
    to: string;
    type: "template";
    template: {
      name: string;
      language: { code: string };
      components: Array<{ type: "body"; parameters: Array<{ type: "text"; text: string }> }>;
    };
  };
}

/**
 * Build the Graph API request for an outbound message WITHOUT sending it. Pure and
 * network-free, so it can be unit-tested and reviewed now. Template body params are
 * positional ({{1}}, {{2}}, …) in the mapping's requiredVars order — the order the
 * approved Meta template must declare.
 */
export function buildMetaGraphRequest(config: MetaConfig, message: OutboundMessage): MetaGraphRequest {
  const mapping = getTemplateMapping(message.templateKey);
  if (!mapping) {
    throw new ProviderRejectedError(`unknown_internal_template:${message.templateKey}`);
  }
  const parameters = mapping.requiredVars.map((name) => ({ type: "text" as const, text: message.variables[name] ?? "" }));
  return {
    url: `https://graph.facebook.com/${config.apiVersion}/${config.phoneNumberId}/messages`,
    headers: {
      // Real Authorization header is added at send time from config.accessToken —
      // never logged. Left out of this pure builder so the token can't leak via a
      // logged request object.
      "content-type": "application/json",
    },
    body: {
      messaging_product: "whatsapp",
      to: message.recipientPhone,
      type: "template",
      template: {
        name: mapping.metaTemplateName,
        language: { code: mapping.metaLanguage },
        components: [{ type: "body", parameters }],
      },
    },
  };
}

/**
 * Meta WhatsApp Cloud API provider — PREPARED, not enabled (Slice 2).
 *
 * Constructing it requires the full credential set (assertMetaConfig throws
 * otherwise), so `WHATSAPP_PROVIDER=meta` without creds fails fast. send() builds
 * the Graph request but makes NO network call and throws meta_not_enabled — real
 * sending is a later slice gated on explicit approval.
 */
export class MetaProvider implements WhatsAppProvider {
  readonly name = "meta";
  readonly config: MetaConfig;

  constructor(env: Env) {
    this.config = assertMetaConfig(env);
  }

  async send(message: OutboundMessage): Promise<SendResult> {
    // Build the request to prove the mapping is correct, then refuse to transmit.
    const request = buildMetaGraphRequest(this.config, message);
    throw new ProviderRejectedError("meta_not_enabled: Meta WhatsApp send is prepared but disabled in this build", {
      url: request.url,
      template: request.body.template.name,
      language: request.body.template.language.code,
    });
  }
}
