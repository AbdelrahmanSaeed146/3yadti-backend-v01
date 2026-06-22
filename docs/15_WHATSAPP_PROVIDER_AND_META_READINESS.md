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

## Complete template matrix (every current + expected WhatsApp template)

Internal keys are the stable contract. `src/whatsapp/templates.ts` (`TEMPLATE_MAP`)
maps each to its simulator template + the (future) Meta template + language +
category; required variables are assembled by the resolver (`src/whatsapp/resolver.ts`)
from the domain. The audit below covers **every existing backend action** that sends,
should send, or logically needs an outbound WhatsApp-style message — not just the
booking paths — so Meta can be connected later without discovering missing templates.

**Status legend:** `ACTIVE` = wired end-to-end and enqueued today · `PREPARED` = flow
exists in code but produces no outbound message yet; the provider contract (map +
resolver) is ready, wiring the enqueue is Slice 3 / a product decision · `FUTURE` =
flow not built yet, template documented · `INTERNAL` = not a customer WhatsApp message.

| Internal key | Action / flow | Status | Backend trigger | →`notifications.whatsapp` | Simulator tmpl | Meta tmpl prepared | Resolver | Credit | Decision |
|---|---|---|---|---|---|---|---|---|---|
| `booking_otp` | Booking OTP (patient funnel) | ACTIVE | `booking/otp.ts` `requestBookingOtp`→`sendAuthOtp` | No — **sync** auth-OTP send (not queued) | `booking_otp` ✓ | `booking_otp` ✓ | n/a (built by `sendAuthOtp`) | free (0) | **Slice 3 done** — real per-msg code; no notification row |
| `booking_confirmation` | Booking confirmed (funnel · manual · waitlist claim) | ACTIVE | `booking:479`; `bookings:853`; `waitlist/offer:259` | Yes | `booking_confirmation` ✓ | ✓ | ✓ | utility (1) | wired |
| `appointment_cancelled` | Patient self-cancel | ACTIVE | `manage/service.ts:109`→`:344` | Yes | `appointment_cancelled` ✓ | ✓ | ✓ | utility (1) | wired |
| `appointment_cancelled_clinic` | Operator / force-close cancel | ACTIVE | `bookings:395/432`→`:677`; `sessions:441`→`:446` | Yes | `appointment_cancelled` ✓ (shared) | ✓ | ✓ | utility (1) | wired |
| `appointment_reassigned` ⚠ | Operator reassign to another doctor | ACTIVE | `bookings:592`→`:677` | Yes | `appointment_cancelled` (approx) | `appointment_reassigned` ✓ (name reserved) | ✓ | utility (1) | wired · dedicated Meta template still to **approve** |
| `appointment_rescheduled` | Reschedule (patient + operator) | ACTIVE | `manage:243`→`:344`; `bookings:538`→`:677` | Yes | `appointment_rescheduled` ✓ | ✓ | ✓ | utility (1) | wired |
| `appointment_delayed` | Delay broadcast | ACTIVE | `queue/service.ts:613`→`:619` | Yes | `appointment_delayed` ✓ | ✓ | ✓ | utility (1) | wired |
| `review_thanks` | Review nudge after a Seen visit | ACTIVE | `reviews/service.ts:76`→`:81` | Yes | `review_thanks` ✓ | ✓ | ✓ | utility (1) billed · Meta cat = marketing | wired |
| `waitlist_offer` | Waitlist slot offer | ACTIVE | `waitlist/offer.ts:122`→`:127` | Yes | `waitlist_offer` ✓ | ✓ | ✓ | utility (1) | wired |
| `login_otp` | Operator + patient phone-login OTP | ACTIVE | `auth/service.ts` `requestOtp`→`sendAuthOtp` | No — **sync** auth-OTP send | `otp_login` ✓ | `login_otp` ✓ | n/a (built by `sendAuthOtp`) | free (0) | **Slice 3 done** — real per-msg code, platform-scoped (`platform:auth`), no notification row |
| `phone_change_otp` | Phone-change double-OTP (patient self · operator self · operator-assisted) | ACTIVE | `auth/service.ts` `requestPhoneChange`; `patients/operator-identity.ts` (`messageTemplate` override) | No — **sync** auth-OTP send | `phone_change_otp` ✓ | `phone_change_otp` ✓ | n/a | free (0) | **Slice 3 done** — real per-msg code (purpose stays `patient_login`; template is the copy) |
| `erasure_otp` | Account-erasure confirmation OTP (patient self · operator-assisted) | ACTIVE | `patients/operator-identity.ts` `requestPatientErasureOtp` (`messageTemplate: "erasure_otp"`) | No — **sync** auth-OTP send | `erasure_otp` ✓ | `erasure_otp` ✓ | n/a | free (0) | **Slice 3 done** — dedicated erasure copy wired (purpose stays `patient_login`; cosmetic, see notes) |
| `hot_action_otp` ⚠ | Owner hot-action step-up OTP (cancel sub · auto-pay · data export) | ACTIVE | `auth/service.ts` `requestHotActionOtp`→`sendAuthOtp`; `billing/subscription.ts`, `exports/service.ts` | No — **sync** auth-OTP send | `otp_login` (approx) | `hot_action_otp` ✓ (name reserved) | n/a | free (0) | **Slice 3 done** · dedicated Meta template + (optionally) a dedicated simulator OTP template still pending |
| `team_invite` | Team / practitioner invite | ACTIVE | `operator/team.ts:95` `inviteMember`→`recordTeamMessage`+enqueue | Yes (paid tiers; Free → skipped) | `team_invite` ✓ (`inviteeName`,`clinicName`,`inviteUrl`) | `team_invite` ✓ | ✓ | utility (1) | **wired now** — no-token deep link to the operator clinic switcher; `inviteUrl` built from `PUBLIC_OPERATOR_BASE_URL` |

⚠ `appointment_reassigned` maps to `appointment_cancelled` in the simulator
(approximate); ⚠ `hot_action_otp` reuses the generic `otp_login` simulator code
template (approximate). Both reserve a **dedicated Meta template name** to create +
approve before going live.

### Not in `TEMPLATE_MAP` — documented here so nothing is left disconnected

| Item | Action / flow | Status | Backend trigger | Simulator tmpl | Decision |
|---|---|---|---|---|---|
| `platform.data_export` | Founder churn alert when a clinic exports its data | **INTERNAL** — a `notification_messages` ledger row with a sentinel recipient (`platform:founder`); **never enqueued** | `exports/service.ts:245` | `platform_alert` (unused) | **NEEDS PRODUCT DECISION**: is the founder churn alert a WhatsApp message to a founder number, or an in-app `admin.rezrv.com` signal? Today it is neither (ledger-only). Not added to `TEMPLATE_MAP` because it is not a customer WhatsApp send. |
| `data_export_ready` (proposed) | "Your data export is ready" download link | **FUTURE** — not built; the export is **synchronous** (the archive is returned in the HTTP response, `exports/service.ts:258`), so there is no async "ready" message | — | `data_export` (unused) | documented; build only if export becomes async |
| `billing_action_required` (proposed) | Billing grace / floor warning to owner/manager | **FUTURE** — not built; the `billing.grace-check` job (docs/08) is not implemented | — | `subscription_hot_action` (unused) | documented; part of the billing-cron / hardening pass |
| recovery-email verification | Operator recovery-email code | **EMAIL channel** — not WhatsApp | `auth/service.ts:313` `requestRecoveryEmail` (`email_challenges`, stub) | n/a | out of WhatsApp scope (separate email channel; delivery also unimplemented) |
| team accept / role-change / remove / leave; request ping / execute / decline | Team & request lifecycle | **none today** | `operator/team.ts`, `operator/requests.ts` | n/a | No outbound message defined for the affected member/requester in the current product. Flag if any should notify (not assumed in scope). |

### Every simulator template is accounted for

The standalone simulator (`whatsapp_simulator/templates.js`) registers 14 templates.
All 14 are now represented above: 9 patient-service (active) + `team_invite` (active) +
`otp_login` (← `login_otp` & `hot_action_otp`) + `phone_change_otp` + `erasure_otp`
(active — Slice 3 real-OTP path, delivered via `sendAuthOtp`) + `data_export` &
`subscription_hot_action` & `platform_alert` (documented future / internal). **No spare/undocumented simulator template remains.** The simulator's
`team_invite` template gained an `inviteeName` greeting var (required) to match the wired
contract; the Meta `team_invite` template must declare the same three body params.

## Gaps that need Slice 3 or a product decision (do not silently defer)

1. **Real per-message OTP code — RESOLVED (Slice 3, 2026-06-22).** Every OTP flow
   (`login_otp`, `phone_change_otp`, `erasure_otp`, `hot_action_otp`, `booking_otp`) now
   generates a fresh **cryptographically-random 6-digit code** per challenge
   (`generateOtpCode`, `crypto.randomInt`). `otp_challenges` stores **only the HMAC**
   (`otpHash`); the raw code is delivered **synchronously** through the provider
   abstraction by `sendAuthOtp` (`src/whatsapp/auth-otp.ts`) and is never persisted.
   Dev/test fallback is a single explicit switch, **`OTP_ALLOW_DEV_CODE`** (default
   `true`): when on, the verifiers also accept the static `OTP_DEV_CODE` and
   `/auth/otp/request` echoes the **real** code in `delivery.dev_code`; when off
   (real-prod cutover) only the delivered code verifies and nothing is echoed. `index.ts`
   warns loudly if it is `true` under `NODE_ENV=production`.
2. **Non-tenant-scoped auth messages — RESOLVED (Slice 3).** Auth OTP deliberately does
   **NOT** go through `notification_messages`/the `notifications.whatsapp` queue (which is
   `tenant_id NOT NULL` and would require persisting the plaintext for the worker).
   `sendAuthOtp` builds the `OutboundMessage` in memory with `tenantId = clinicId =
   "platform:auth"` (a provider-side label, **never** a DB tenant row), `creditCost = 0`,
   `isOtp = true`, and calls `provider.send()` directly. No clinic wallet is ever touched;
   no `whatsapp_ledger` row is written for auth OTP. `otp_challenges` is the audit trail.
   This is the clean platform/auth path — not a fake-tenant hack. **Note (erasure copy):**
   operator-assisted phone-change/erasure still mint a `patient_login`-**purpose** challenge
   (replay protection unchanged) and only override the *delivered template* via
   `messageTemplate` (`phone_change_otp` / `erasure_otp`). Specialising the copy is purely
   cosmetic and safe — it required no new OTP purpose, no migration, and no
   product/security decision.
3. **Team invite delivery — RESOLVED (wired).** `inviteMember` now records + enqueues a
   `team_invite` WhatsApp on every invite, scoped to the inviting clinic. Decisions taken
   (Ahmed, 2026-06-22): **(a) no-token deep link** — `inviteUrl` points at the operator
   clinic switcher (`PUBLIC_OPERATOR_BASE_URL` + `/clinics`); the invitee logs in with
   phone+OTP and accepts the pending-invitation card (OPR-02). Security is phone+OTP, not
   a capability token, so no migration was needed. **(b) credit** = utility weight 1 on a
   new `team` thread, gated by the WhatsApp-automation paywall (Free → `skipped`; login
   stays the universal fallback). **(c)** invites are delivered out-of-band on paid tiers.
   Deferred to its own slice (not this WhatsApp work): the **global doctor-profile**
   refactor (one shared name/specialty/bio across clinics with edit-propagation +
   prefill of existing doctors) — the multi-clinic *membership* model already works.
4. **Founder/platform alert channel (product decision).** `platform.data_export` is an
   internal ledger row with a sentinel recipient. Decide whether founder alerts go out
   as WhatsApp (to a founder number) or render on the unbuilt `admin.rezrv.com` surface.
5. **`hot_action_otp` simulator template (optional).** Hot-action OTP currently reuses
   the generic `otp_login` simulator template. If a distinct dev message is wanted, add
   a dedicated simulator template (a simulator change — ask first).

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
  (`src/whatsapp/redact.ts`), and never logged. Auth OTP (Slice 3) never reaches the
  ledger or `notification_messages` at all — the raw code lives only in the in-memory
  `OutboundMessage` and the simulator inbox; `sendAuthOtp` logs only a redacted
  one-liner (`describeForLog`) on failure, never the code, the rendered body, or the
  provider error detail. `otp_challenges` stores the HMAC only.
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
3. **Create & get approved** the full message-template set (Arabic) named in
   `TEMPLATE_MAP` — the 9 patient-service templates **plus** the dedicated ones with
   no exact equivalent yet: `appointment_reassigned` (utility), and the
   authentication templates `login_otp`, `phone_change_otp`, `erasure_otp`,
   `hot_action_otp`, plus the `team_invite` (utility) template. Template names +
   languages + categories all live in `TEMPLATE_MAP` (see the matrix above).
4. Configure the **webhook**: callback URL `https://<api-host>/v1/webhooks/whatsapp`,
   set `META_WHATSAPP_WEBHOOK_VERIFY_TOKEN`, subscribe to `messages` (statuses).
5. Set `META_WHATSAPP_APP_SECRET` for signature validation.
6. Set `WHATSAPP_PROVIDER=meta` + the three required creds, and **enable the real
   send** in `MetaProvider.send()` (currently throws `meta_not_enabled`) — gated on
   explicit approval.

### Still needed later (not in this slice)
- Real Meta credentials + an approved template set (the full `TEMPLATE_MAP`, incl.
  `appointment_reassigned` + the auth/team templates).
- The real `MetaProvider.send()` Graph call (the request is already shaped by
  `buildMetaGraphRequest`).
- Webhook status application: map delivery/read statuses to `whatsapp_ledger` by
  `provider_message_id` (the GET/POST stubs exist, inert unless `meta`).
- **Auth OTP real-send path — DONE (Slice 3).** Login / phone-change / erasure /
  hot-action / booking OTP all generate a real per-message code and deliver it through
  `sendAuthOtp` (the same provider abstraction). Remaining for real production: (a) set
  `OTP_ALLOW_DEV_CODE=false` at the prod cutover; (b) harden the **synchronous** auth-OTP
  send for Meta — today a provider failure is logged-and-swallowed (best-effort, dev/
  staging), but under real Meta a delivery failure should surface to the caller / allow a
  resend so the user isn't left without a code. (`team_invite` was wired earlier; see the
  matrix.)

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
