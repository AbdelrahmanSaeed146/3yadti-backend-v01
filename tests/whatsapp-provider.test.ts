import { describe, expect, it } from "vitest";

import { loadEnv, type Env } from "../src/config/env.js";
import {
  buildMetaGraphRequest,
  createWhatsAppProvider,
  LedgerProvider,
  MetaConfigError,
  MetaProvider,
  ProviderRejectedError,
  ProviderUnavailableError,
  SimulatorHttpProvider,
  assertMetaConfig,
  getTemplateMapping,
  type OutboundMessage,
} from "../src/whatsapp/index.js";

/**
 * Provider abstraction unit tests — no DB, no network. The simulator HTTP is
 * exercised through an injected fake fetch (consistent with the suite's no-mock-
 * infra convention). Covers: factory selection, the exact wire payload, success,
 * simulator-unavailable, invalid response, idempotency-key contract, and Meta
 * config-gating (no Meta network call is ever made).
 */

function makeEnv(overrides: Record<string, string> = {}): Env {
  return loadEnv({
    DATABASE_URL: "postgres://localhost:5432/test",
    JWT_SECRET: "test-secret-please-1234",
    ...overrides,
  });
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function sampleMessage(overrides: Partial<OutboundMessage> = {}): OutboundMessage {
  return {
    tenantId: "tenant-1",
    clinicId: "tenant-1",
    recipientPhone: "+201000000000",
    templateKey: "booking_confirmation",
    locale: "ar",
    category: "service",
    variables: { doctorName: "Dr. Salma", time: "5:30 PM", manageUrl: "http://localhost:3000/m/tok" },
    creditCost: 1,
    idempotencyKey: "msg-123",
    isOtp: false,
    ...overrides,
  };
}

describe("createWhatsAppProvider — factory selection", () => {
  it("defaults to the in-process ledger provider", () => {
    const provider = createWhatsAppProvider(makeEnv());
    expect(provider).toBeInstanceOf(LedgerProvider);
    expect(provider.name).toBe("ledger");
  });

  it("selects the simulator_http provider", () => {
    const provider = createWhatsAppProvider(makeEnv({ WHATSAPP_PROVIDER: "simulator_http" }));
    expect(provider).toBeInstanceOf(SimulatorHttpProvider);
    expect(provider.name).toBe("simulator_http");
  });

  it("meta is config-gated — throws without credentials, never falls back silently", () => {
    expect(() => createWhatsAppProvider(makeEnv({ WHATSAPP_PROVIDER: "meta" }))).toThrow(MetaConfigError);
  });

  it("meta constructs with full credentials", () => {
    const provider = createWhatsAppProvider(
      makeEnv({
        WHATSAPP_PROVIDER: "meta",
        META_WHATSAPP_PHONE_NUMBER_ID: "111",
        META_WHATSAPP_BUSINESS_ACCOUNT_ID: "222",
        META_WHATSAPP_ACCESS_TOKEN: "tok",
      }),
    );
    expect(provider).toBeInstanceOf(MetaProvider);
    expect(provider.name).toBe("meta");
  });
});

describe("LedgerProvider", () => {
  it("simulates in-process with no network", async () => {
    const result = await new LedgerProvider().send(sampleMessage());
    expect(result.providerMessageId).toBeNull();
    expect(result.status).toBe("simulated");
  });
});

describe("SimulatorHttpProvider — wire contract", () => {
  it("POSTs the exact 9-field body with the mapped simulator key and variables as payload", async () => {
    let captured: { url: string; body: any } | null = null;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      captured = { url, body: JSON.parse(String(init.body)) };
      return jsonResponse(201, { id: "sim-1", status: "simulated" });
    }) as unknown as typeof fetch;

    const provider = new SimulatorHttpProvider({ baseUrl: "http://sim:4000/", fetchImpl });
    const message = sampleMessage();
    await provider.send(message);

    expect(captured!.url).toBe("http://sim:4000/messages");
    expect(captured!.body).toEqual({
      tenantId: "tenant-1",
      clinicId: "tenant-1",
      recipientPhone: "+201000000000",
      templateKey: "booking_confirmation",
      locale: "ar",
      category: "service",
      payload: { doctorName: "Dr. Salma", time: "5:30 PM", manageUrl: "http://localhost:3000/m/tok" },
      creditCost: 1,
      idempotencyKey: "msg-123",
    });
  });

  it("maps an operator-only internal key to a registered simulator template", async () => {
    let body: any = null;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return jsonResponse(201, { id: "sim-2", status: "simulated" });
    }) as unknown as typeof fetch;
    const provider = new SimulatorHttpProvider({ baseUrl: "http://sim:4000", fetchImpl });
    await provider.send(sampleMessage({ templateKey: "appointment_cancelled_clinic", variables: { doctorName: "Dr. X", time: "now" } }));
    expect(body.templateKey).toBe(getTemplateMapping("appointment_cancelled_clinic")!.simulatorKey);
    expect(body.templateKey).toBe("appointment_cancelled");
  });

  it("uses the notification id as the idempotency key", async () => {
    let body: any = null;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return jsonResponse(200, { id: "sim-existing", status: "simulated" });
    }) as unknown as typeof fetch;
    const provider = new SimulatorHttpProvider({ baseUrl: "http://sim:4000", fetchImpl });
    const result = await provider.send(sampleMessage({ idempotencyKey: "msg-xyz" }));
    expect(body.idempotencyKey).toBe("msg-xyz");
    // A 200 (idempotent existing) is treated as success, not an error.
    expect(result.providerMessageId).toBe("sim-existing");
  });

  it("returns the provider message id + status on success", async () => {
    const fetchImpl = (async () => jsonResponse(201, { id: "sim-9", status: "simulated" })) as unknown as typeof fetch;
    const provider = new SimulatorHttpProvider({ baseUrl: "http://sim:4000", fetchImpl });
    const result = await provider.send(sampleMessage());
    expect(result).toMatchObject({ providerMessageId: "sim-9", status: "simulated" });
  });
});

describe("SimulatorHttpProvider — failure modes", () => {
  it("network failure → ProviderUnavailableError (retryable)", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const provider = new SimulatorHttpProvider({ baseUrl: "http://sim:4000", fetchImpl });
    await expect(provider.send(sampleMessage())).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it("5xx → ProviderUnavailableError (retryable)", async () => {
    const fetchImpl = (async () => jsonResponse(503, { error: "down" })) as unknown as typeof fetch;
    const provider = new SimulatorHttpProvider({ baseUrl: "http://sim:4000", fetchImpl });
    await expect(provider.send(sampleMessage())).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it("4xx (unknown_template / missing vars) → ProviderRejectedError (permanent)", async () => {
    const fetchImpl = (async () => jsonResponse(422, { error: "missing_template_variables", missing: ["doctorName"] })) as unknown as typeof fetch;
    const provider = new SimulatorHttpProvider({ baseUrl: "http://sim:4000", fetchImpl });
    await expect(provider.send(sampleMessage())).rejects.toBeInstanceOf(ProviderRejectedError);
  });

  it("non-JSON response → ProviderRejectedError", async () => {
    const fetchImpl = (async () => new Response("<html>oops</html>", { status: 200 })) as unknown as typeof fetch;
    const provider = new SimulatorHttpProvider({ baseUrl: "http://sim:4000", fetchImpl });
    await expect(provider.send(sampleMessage())).rejects.toBeInstanceOf(ProviderRejectedError);
  });

  it("missing message id → ProviderRejectedError", async () => {
    const fetchImpl = (async () => jsonResponse(201, { status: "simulated" })) as unknown as typeof fetch;
    const provider = new SimulatorHttpProvider({ baseUrl: "http://sim:4000", fetchImpl });
    await expect(provider.send(sampleMessage())).rejects.toBeInstanceOf(ProviderRejectedError);
  });
});

describe("Meta provider — prepared, not enabled (no network)", () => {
  it("assertMetaConfig throws with the missing var names when incomplete", () => {
    try {
      assertMetaConfig(makeEnv({ WHATSAPP_PROVIDER: "meta" }));
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(MetaConfigError);
      expect((error as MetaConfigError).missing).toContain("META_WHATSAPP_ACCESS_TOKEN");
    }
  });

  it("send() refuses to transmit — throws meta_not_enabled, never calls the network", async () => {
    const provider = new MetaProvider(
      makeEnv({
        WHATSAPP_PROVIDER: "meta",
        META_WHATSAPP_PHONE_NUMBER_ID: "111",
        META_WHATSAPP_BUSINESS_ACCOUNT_ID: "222",
        META_WHATSAPP_ACCESS_TOKEN: "tok",
      }),
    );
    await expect(provider.send(sampleMessage())).rejects.toThrow(/meta_not_enabled/);
  });

  it("prepared auth/account/team keys map to existing simulator templates + Meta names + categories", () => {
    expect(getTemplateMapping("login_otp")).toMatchObject({
      simulatorKey: "otp_login",
      metaTemplateName: "login_otp",
      isOtp: true,
      category: "authentication",
      requiredVars: ["otpCode"],
    });
    expect(getTemplateMapping("phone_change_otp")).toMatchObject({ simulatorKey: "phone_change_otp", isOtp: true, category: "authentication" });
    expect(getTemplateMapping("erasure_otp")).toMatchObject({ simulatorKey: "erasure_otp", isOtp: true, category: "authentication" });
    // Hot-action OTP reuses the generic simulator code template (approximate); Meta needs its own template.
    expect(getTemplateMapping("hot_action_otp")).toMatchObject({ simulatorKey: "otp_login", metaTemplateName: "hot_action_otp", isOtp: true, approximate: true });
    expect(getTemplateMapping("team_invite")).toMatchObject({
      simulatorKey: "team_invite",
      metaTemplateName: "team_invite",
      isOtp: false,
      category: "utility",
      requiredVars: ["inviteeName", "clinicName", "inviteUrl"],
    });
  });

  it("every template mapping declares a WhatsApp/Meta category", () => {
    const keys = [
      "booking_otp", "booking_confirmation", "appointment_cancelled", "appointment_cancelled_clinic",
      "appointment_reassigned", "appointment_rescheduled", "appointment_delayed", "review_thanks",
      "waitlist_offer", "login_otp", "phone_change_otp", "erasure_otp", "hot_action_otp", "team_invite",
    ] as const;
    for (const key of keys) {
      const mapping = getTemplateMapping(key);
      expect(mapping, key).toBeTruthy();
      expect(["authentication", "utility", "marketing", "platform"], key).toContain(mapping!.category);
    }
  });

  it("buildMetaGraphRequest shapes a valid Cloud API template request (positional params, no token in object)", () => {
    const config = assertMetaConfig(
      makeEnv({
        WHATSAPP_PROVIDER: "meta",
        META_WHATSAPP_API_VERSION: "v21.0",
        META_WHATSAPP_PHONE_NUMBER_ID: "PNID",
        META_WHATSAPP_BUSINESS_ACCOUNT_ID: "WABA",
        META_WHATSAPP_ACCESS_TOKEN: "secret-token",
      }),
    );
    const request = buildMetaGraphRequest(config, sampleMessage());
    expect(request.url).toBe("https://graph.facebook.com/v21.0/PNID/messages");
    expect(request.body.messaging_product).toBe("whatsapp");
    expect(request.body.template.name).toBe("booking_confirmation");
    expect(request.body.template.language.code).toBe("ar");
    // Positional body params in requiredVars order: doctorName, time, manageUrl.
    expect(request.body.template.components[0]!.parameters.map((p) => p.text)).toEqual([
      "Dr. Salma",
      "5:30 PM",
      "http://localhost:3000/m/tok",
    ]);
    // The access token must not leak into the serialisable request object.
    expect(JSON.stringify(request)).not.toContain("secret-token");
  });
});
