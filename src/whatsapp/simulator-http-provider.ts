import {
  ProviderRejectedError,
  ProviderUnavailableError,
  type OutboundMessage,
  type SendResult,
  type WhatsAppProvider,
} from "./provider.js";
import { getTemplateMapping } from "./templates.js";

type FetchLike = typeof globalThis.fetch;

export interface SimulatorHttpOptions {
  baseUrl: string;
  /** Injectable for tests — defaults to the global fetch. */
  fetchImpl?: FetchLike | undefined;
  timeoutMs?: number | undefined;
}

/**
 * Delivers to the standalone WhatsApp Simulator — a Meta-compatible dev provider.
 * From the backend's perspective this behaves like a real provider: it POSTs the
 * resolved message and persists the returned id/status. It NEVER sends a real
 * WhatsApp message.
 *
 * Error contract (consumed by the worker):
 *   - network/abort/5xx  → ProviderUnavailableError (retryable, no debit)
 *   - 4xx / non-JSON / missing id → ProviderRejectedError (permanent, marked failed)
 */
export class SimulatorHttpProvider implements WhatsAppProvider {
  readonly name = "simulator_http";
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(opts: SimulatorHttpOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  async send(message: OutboundMessage): Promise<SendResult> {
    const mapping = getTemplateMapping(message.templateKey);
    if (!mapping) {
      throw new ProviderRejectedError(`unknown_internal_template:${message.templateKey}`);
    }

    // The exact 9-field dev contract. `payload` carries the resolved template
    // variables; idempotencyKey is the notification id so a retry de-dupes.
    const requestBody = {
      tenantId: message.tenantId,
      clinicId: message.clinicId,
      recipientPhone: message.recipientPhone,
      templateKey: mapping.simulatorKey,
      locale: message.locale,
      category: message.category,
      payload: message.variables,
      creditCost: message.creditCost,
      idempotencyKey: message.idempotencyKey,
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });
    } catch (error) {
      throw new ProviderUnavailableError(`simulator unreachable at ${this.baseUrl}/messages`, error);
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 500) {
      throw new ProviderUnavailableError(`simulator responded ${response.status}`);
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch (error) {
      throw new ProviderRejectedError("simulator returned a non-JSON response", error);
    }

    if (response.status >= 400) {
      const detail = (json as { error?: unknown })?.error ?? response.status;
      throw new ProviderRejectedError(`simulator rejected the message: ${String(detail)}`, json);
    }

    const id = (json as { id?: unknown })?.id;
    if (typeof id !== "string") {
      throw new ProviderRejectedError("simulator response missing a message id", json);
    }
    const status = (json as { status?: unknown })?.status;
    return { providerMessageId: id, status: typeof status === "string" ? status : "simulated", raw: json };
  }
}
