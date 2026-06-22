# 15 · WhatsApp provider & Meta readiness (Slice 2)

Status: **dev-ready on the simulator; Meta prepared, not enabled.** No real WhatsApp
message is ever sent in this build; no Meta network call is made.

## Design principle — Meta-first, simulator as a dev replacement

Business flows never know which provider is active. They create a **provider-neutral
notification intent** (a `notification_messages` row with a stable internal template
key). The **provider layer** translates each intent to the selected provider's wire
format. The standalone simulator is just a Meta-compatible dev provider — there are
no simulator-specific assumptions in the business flows or the resolver.

```
business flow → recordPatientMessage (intent) → enqueue
                                                   │
                          notifications.whatsapp worker (deliverNotification)
                                                   │
                 resolver: intent → provider-neutral OutboundMessage (variables)
                                                   │
                       WhatsAppProvider.send()  ── ledger | simulator_http | meta
                                                   │
                 persist whatsapp_ledger + mark sent + Flow 9 credit debit
```

Switching to Meta later is **env/config + credentials + enabling the real send** —
not a redesign.

## Provider modes (`WHATSAPP_PROVIDER`)

| Mode | Behaviour | Network |
|---|---|---|
| `ledger` (default) | In-process simulate; writes the ledger; Flow 9 debit runs. Keeps tests + worker-less boot offline. | none |
| `simulator_http` | POST to the standalone simulator (`WHATSAPP_SIMULATOR_BASE_URL`). Behaves like a real provider. | HTTP to simulator only |
| `meta` | Meta Cloud API. **Prepared, not enabled** — `send()` builds the Graph request then throws `meta_not_enabled`. Construction requires the full credential set. | none yet |

Selected once at boot (`createWhatsAppProvider`). `meta` without credentials throws
at construction (fail fast) — it never silently falls back or calls Meta with empty
creds.

## Internal template keys → provider mapping

Internal keys are the stable contract. `src/whatsapp/templates.ts` maps them to the
simulator template and the (future) Meta template + language. Required variables are
assembled by the resolver (`src/whatsapp/resolver.ts`) from the domain.

| Internal key | Simulator template | Meta template (to approve) | Required variables | Source |
|---|---|---|---|---|
| `booking_otp` | `booking_otp` | `booking_otp` | `otpCode` | dev code (real per-msg code = Slice 3) |
| `booking_confirmation` | `booking_confirmation` | `booking_confirmation` | `doctorName, time, manageUrl` | appointment + manage token |
| `appointment_cancelled` | `appointment_cancelled` | `appointment_cancelled` | `doctorName, time` | appointment |
| `appointment_cancelled_clinic` | `appointment_cancelled` | `appointment_cancelled` | `doctorName, time` | appointment |
| `appointment_reassigned` ⚠ | `appointment_cancelled` | **`appointment_reassigned` (new)** | `doctorName, time` | appointment |
| `appointment_rescheduled` | `appointment_rescheduled` | `appointment_rescheduled` | `doctorName, oldTime, newTime, manageUrl` | appointment + intent payload (D1) |
| `appointment_delayed` | `appointment_delayed` | `appointment_delayed` | `doctorName, delayMinutes` | appointment + intent payload |
| `review_thanks` | `review_thanks` | `review_thanks` | `patientName, doctorName` | appointment + patient |
| `waitlist_offer` | `waitlist_offer` | `waitlist_offer` | `doctorName, time, acceptUrl` | waitlist offer → hold |

⚠ `appointment_reassigned` has no exact simulator template; it maps to
`appointment_cancelled` in dev (approximate). **A dedicated Meta template is still
needed** (see below).

### Dev wire contract (`POST {WHATSAPP_SIMULATOR_BASE_URL}/messages`)

```json
{ "tenantId", "clinicId", "recipientPhone", "templateKey", "locale",
  "category", "payload": { ...resolved variables... }, "creditCost", "idempotencyKey" }
```
`idempotencyKey` is the `notification_messages.id` — a retried send de-dupes at the
simulator and never double-bills.

## Credit accounting & idempotency (unchanged from Flow 9)

- Credit cost is fixed at intent time (`creditWeightFor`): OTP 0, utility/service 1,
  marketing 15. **OTP/auth never debits.**
- Debit happens only after a **confirmed** send, inside the tenant transaction
  (`debitForSend`). Transient provider failure → no debit, pg-boss retries.
- Idempotency is double-locked: the worker's `status='queued'` guard + the provider
  idempotency key.

## Secret hygiene

- OTP codes are redacted from the ledger `body` and stored `provider_payload`
  (`src/whatsapp/redact.ts`), and never logged.
- Meta access token / app secret live only in env, never in git, never in a logged
  request object (`buildMetaGraphRequest` omits the Authorization header).

## Meta readiness

### Env vars
| Var | Purpose | Required for `meta` |
|---|---|---|
| `META_WHATSAPP_API_VERSION` | Graph API version (default `v21.0`) | has default |
| `META_WHATSAPP_PHONE_NUMBER_ID` | sender phone number id | ✅ |
| `META_WHATSAPP_BUSINESS_ACCOUNT_ID` | WABA id | ✅ |
| `META_WHATSAPP_ACCESS_TOKEN` | system-user / app token | ✅ |
| `META_WHATSAPP_WEBHOOK_VERIFY_TOKEN` | webhook GET handshake | for webhook |
| `META_WHATSAPP_APP_SECRET` | validate `X-Hub-Signature-256` | for webhook |

### Setup checklist (when going live)
1. Create/verify the **WhatsApp Business Account (WABA)** and the platform-owned
   3yadti number; capture the **phone number id**.
2. Generate a long-lived **system-user access token** with `whatsapp_business_messaging`.
3. **Create & get approved** the message templates listed above (Arabic, plus the
   **new `appointment_reassigned`** template that has no equivalent yet). Template
   names + languages live in `TEMPLATE_MAP`.
4. Configure the **webhook**: callback URL `https://<api-host>/v1/webhooks/whatsapp`,
   set `META_WHATSAPP_WEBHOOK_VERIFY_TOKEN`, subscribe to `messages` (statuses).
5. Set `META_WHATSAPP_APP_SECRET` for signature validation.
6. Set `WHATSAPP_PROVIDER=meta` + the three required creds, and **enable the real
   send** in `MetaProvider.send()` (currently throws `meta_not_enabled`) — gated on
   explicit approval.

### Still needed later (not in this slice)
- Real Meta credentials + an approved template set (incl. `appointment_reassigned`).
- The real `MetaProvider.send()` Graph call (the request is already shaped by
  `buildMetaGraphRequest`).
- Webhook status application: map delivery/read statuses to `whatsapp_ledger` by
  `provider_message_id` (the GET/POST stubs exist, inert unless `meta`).
- Real per-message OTP threading for `booking_otp` over Meta (Slice 3, "real OTP path").

## Webhook stubs (inert unless `meta`)
`GET /v1/webhooks/whatsapp` — Meta verification handshake.
`POST /v1/webhooks/whatsapp` — status callbacks; validates `X-Hub-Signature-256`
against `META_WHATSAPP_APP_SECRET`, acknowledges, does not yet apply. Both return
`404` unless `WHATSAPP_PROVIDER=meta`, so they are non-breaking in simulator mode.

## Running the simulator (dev)
- Local: `cd whatsapp_simulator && npm install && npm run dev` → http://localhost:4000;
  set `WHATSAPP_PROVIDER=simulator_http`, `WHATSAPP_SIMULATOR_BASE_URL=http://localhost:4000`.
- Railway (shared dev/staging): deployed as a **separate service** `whatsapp-simulator`
  in the `3yadti-backend` Railway project (1 GB volume at `/data`, `DATA_DIR=/data`,
  no auth — dev/staging only). Point the backend at it with
  `WHATSAPP_SIMULATOR_BASE_URL=https://whatsapp-simulator-production-63e2.up.railway.app`.
