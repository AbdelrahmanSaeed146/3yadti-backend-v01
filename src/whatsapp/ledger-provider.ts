import type { OutboundMessage, SendResult, WhatsAppProvider } from "./provider.js";

/**
 * In-process delivery — no network. This is the pre-Slice-2 behaviour preserved as
 * a first-class provider: the worker still persists a whatsapp_ledger row and the
 * Flow 9 credit accounting still runs, but nothing leaves the process. Default
 * provider, so the test suite and a worker-less local boot stay fully offline.
 */
export class LedgerProvider implements WhatsAppProvider {
  readonly name = "ledger";

  async send(message: OutboundMessage): Promise<SendResult> {
    return {
      providerMessageId: null,
      status: "simulated",
      raw: { provider: "ledger", simulated: true, templateKey: message.templateKey },
    };
  }
}
