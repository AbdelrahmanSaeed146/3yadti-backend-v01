import type { Env } from "../config/env.js";
import { LedgerProvider } from "./ledger-provider.js";
import { MetaProvider } from "./meta-provider.js";
import type { WhatsAppProvider } from "./provider.js";
import { SimulatorHttpProvider } from "./simulator-http-provider.js";

export interface ProviderDeps {
  /** Injectable fetch for the simulator_http provider (tests). */
  fetchImpl?: typeof globalThis.fetch | undefined;
}

/**
 * Select the WhatsApp provider from config. The ONLY place a provider is chosen.
 *   ledger         → in-process simulate (default; offline)
 *   simulator_http → standalone simulator over HTTP
 *   meta           → Meta Cloud API (throws here if credentials are incomplete —
 *                    never silently falls back, never calls Meta with empty creds)
 */
export function createWhatsAppProvider(env: Env, deps: ProviderDeps = {}): WhatsAppProvider {
  switch (env.WHATSAPP_PROVIDER) {
    case "simulator_http":
      return new SimulatorHttpProvider({ baseUrl: env.WHATSAPP_SIMULATOR_BASE_URL, fetchImpl: deps.fetchImpl });
    case "meta":
      return new MetaProvider(env);
    case "ledger":
    default:
      return new LedgerProvider();
  }
}
