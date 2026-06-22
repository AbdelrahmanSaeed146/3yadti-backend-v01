import { createHmac, timingSafeEqual } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";

import type { Env } from "../../config/env.js";

/**
 * Meta WhatsApp Cloud API webhook — PREPARED, inert (Slice 2).
 *
 *   GET  /v1/webhooks/whatsapp  — Meta verification handshake (echoes hub.challenge
 *                                 when hub.verify_token matches).
 *   POST /v1/webhooks/whatsapp  — delivery/read status callbacks, validated against
 *                                 X-Hub-Signature-256 using META_WHATSAPP_APP_SECRET.
 *
 * Both endpoints return 404 unless WHATSAPP_PROVIDER=meta, so they are completely
 * non-breaking in ledger/simulator mode. The POST handler acknowledges valid
 * callbacks but does NOT yet apply them to whatsapp_ledger — mapping statuses to
 * provider_message_id lands in the real-Meta slice.
 */
export function createWhatsAppWebhookRoute(options: { env: Env }) {
  const app = new OpenAPIHono();
  const { env } = options;
  const metaActive = env.WHATSAPP_PROVIDER === "meta";

  app.get("/webhooks/whatsapp", (c) => {
    if (!metaActive) return c.json({ error: "not_found" }, 404);
    const mode = c.req.query("hub.mode");
    const token = c.req.query("hub.verify_token");
    const challenge = c.req.query("hub.challenge");
    const verifyToken = env.META_WHATSAPP_WEBHOOK_VERIFY_TOKEN;
    if (mode === "subscribe" && verifyToken && token === verifyToken) {
      return c.text(challenge ?? "", 200);
    }
    return c.json({ error: "forbidden" }, 403);
  });

  app.post("/webhooks/whatsapp", async (c) => {
    if (!metaActive) return c.json({ error: "not_found" }, 404);
    const rawBody = await c.req.text();
    const signature = c.req.header("x-hub-signature-256");
    if (!verifyMetaSignature(env.META_WHATSAPP_APP_SECRET, rawBody, signature)) {
      return c.json({ error: "invalid_signature" }, 401);
    }
    // Prepared, not applied (Slice 2). Acknowledge so Meta does not retry.
    return c.json({ received: true }, 200);
  });

  return app;
}

function verifyMetaSignature(appSecret: string | undefined, rawBody: string, header: string | undefined): boolean {
  if (!appSecret || !header) return false;
  const expected = `sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;
  const actualBuf = Buffer.from(header);
  const expectedBuf = Buffer.from(expected);
  return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
}
