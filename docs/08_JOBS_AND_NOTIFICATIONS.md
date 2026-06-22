# Jobs and Notifications

Status: async work and messaging contract for MVP backend.
Queue engine: pg-boss.
Delivery mode: local WhatsApp ledger/simulator until live delivery is explicitly enabled.

## Principles

- The database state change is the source of truth.
- Jobs are retriable and idempotent.
- Notification records are written before provider delivery is attempted.
- OTP is always free.
- Paid sends create credit ledger entries according to weight rules.
- Failed paid delivery still charges when the provider attempt was made.
- Patient and team threads never mix.

## Queue Catalog

| Queue | Purpose | Producer | Consumer |
| --- | --- | --- | --- |
| `holds.release-expired` | Release patient/operator holds | booking/hold creation, scheduler | availability worker |
| `otp.expire` | Expire stale OTP challenges | OTP service | auth worker |
| `notifications.whatsapp` | Process ledger messages | booking, queue, billing, team | notification worker |
| `waitlist.offer-next` | Offer freed slot to next FIFO patient | cancel/reschedule/hold expiry | waitlist worker |
| `waitlist.expire-offer` | Expire unclaimed offer after 30 minutes | waitlist offer creation | waitlist worker |
| `requests.reping-stale` | Re-ping stale operator requests | request creation scheduler | request worker |
| `reports.export` | Generate CSV exports | reports endpoint | report worker |
| `data-export.generate` | Generate full clinic data export | data export endpoint | export worker |
| `tenant.archive-purge` | Purge archived tenant after retention | lifecycle scheduler | lifecycle worker |
| `billing.grace-check` | Grace/floor reminders | billing scheduler | billing worker |

Existing scaffold queue names can be expanded to this catalog as slices land.

## Notification Threads

| Thread | Audience | Examples |
| --- | --- | --- |
| `patient_service` | patient/account-holder | OTP, confirmation, reminder, turn, delay, cancel/rebook, waitlist offer, review invite, follow-up |
| `team` | clinic operator/team | login OTP, invite, request ping, payment grace, floor warning |
| `operator_notification_center` | in-app clinic bell | WA failure, stale request, export ready, billing warning |
| `platform_internal` | founder/platform | data export churn signal, recovery alert, compliance report |

Rules:

- Patient thread uses patient-facing sender identity.
- Team thread uses team/operator sender identity.
- STOP on patient thread replies once with privacy/switch link.
- No patient names in public/lobby-style messages.

## Message Event Contract

`notification_messages` stores:

- tenant id.
- recipient phone.
- thread.
- template key.
- category: OTP, service, patient-touch, billing, team, platform.
- credit weight and computed credit cost.
- payload JSON.
- status: queued, sent, delivered, failed, skipped.
- related appointment/patient/request/export IDs.

`whatsapp_ledger` stores:

- direction.
- rendered body.
- provider payload or simulator payload.
- provider status.
- created/sent/failed timestamps.

## Message Triggers

| Trigger | Message | Cost |
| --- | --- | --- |
| OTP request | login/booking/hot-action OTP | free, weight 0 |
| Booking confirmed | confirmation and manage link | paid if automated tier allows; Free uses copy/share UI |
| Reminder due | appointment reminder | paid |
| Queue call next/near turn | your turn/soon | paid |
| Delay broadcast | delay notice | paid, doctor's own exception allowed |
| Clinic cancellation | cancel and rebook link | paid |
| Reschedule/reassign | updated booking details | paid |
| Waitlist offer | freed slot claim link | paid |
| Review invite | after seen appointment | paid where enabled |
| Team invite | invite/login guidance | team ledger |
| Request ping/outcome | request created/executed/declined | team ledger |
| Payment grace/floor | owner/manager warning | team ledger |
| Export ready | in-app notification, optional team message | team ledger |

## Hold Release Job

Producer:
- patient hold creation.
- operator hold creation.

Handler:
1. Load active hold by id.
2. If `expires_at` is in the future, no-op or reschedule.
3. Set `released_at`.
4. Emit queue/availability event if the slot is now visible.
5. If hold belonged to a waitlist offer, trigger `waitlist.offer-next`.

Idempotency:
- If `released_at` is already set, return success.

## Waitlist Jobs

### `waitlist.offer-next`

Handler:
1. Lock the freed slot.
2. Load first active FIFO entry matching doctor/service/date.
3. Create offer and short hold.
4. Create claim token expiring in 30 minutes.
5. Queue waitlist offer message.
6. Queue `waitlist.expire-offer`.

No eligible entry:
- Release slot as public availability.

### `waitlist.expire-offer`

Handler:
1. Load offer.
2. If claimed, no-op.
3. Mark expired.
4. Mark entry active/skipped according to retry policy.
5. Trigger next offer.

## Notification Worker

As of Slice 2 the handler delivers through the WhatsApp **provider abstraction**
(`src/whatsapp/`), selected by `WHATSAPP_PROVIDER` (`ledger` | `simulator_http` |
`meta`). Business flows still emit provider-neutral intents; the worker resolves each
intent to a provider-neutral `OutboundMessage` and the provider serialises it. See
`docs/15_WHATSAPP_PROVIDER_AND_META_READINESS.md`.

Handler:
1. Load queued `notification_messages` (status guard = idempotency).
2. Resolve the intent → `OutboundMessage` (template variables from the domain).
3. `provider.send()` — transient failure retries (no debit); permanent reject marks failed.
4. Persist `whatsapp_ledger` (provider id/status; OTP redacted).
5. Mark sent; for paid sends (weight > 0) debit the credit wallet (`debitForSend`).

Rules:
- Fire-time validation matters; stale permission/credit/package data can block send.
- No partial bulk send unless the product flow explicitly allows partial results. Built MVP bulk patient-touch should fail before sending if prechecks fail.
- Patient with reminders off is marked manual-call-required, not messaged.

## Request Re-Ping Job

Handler:
1. Find pending requests older than threshold.
2. Revalidate request still relevant.
3. Add request event.
4. Queue team ping to owner/manager.

Rules:
- Never auto-execute.
- Declined requests are terminal unless recreated.

## Export Jobs

### Reports CSV

Handler:
1. Validate actor still has `reports.export`.
2. Re-run report query from source tables.
3. Store file metadata.
4. Mark job complete.
5. Notify operator notification center.

### Full Clinic Data Export

Handler:
1. Validate export job was created by owner with hot OTP.
2. Collect tenant-owned data.
3. Apply safe export formatting.
4. Store file metadata and expiry.
5. Audit completion.
6. Notify owner and platform internal channel.

## Billing Jobs

Grace/floor checks:

- Detect payment failure grace countdown.
- Notify owner/manager daily during grace.
- Disable paid sends where policy requires.
- Never disable core booking, OTP, queue, manage links.

Credit floor:

- Block paid sends at floor.
- Show ways out in subscription UI.
- Recharge packs are deferred, so do not implement recharge endpoint in MVP.

## Worker Test Checklist

- Job can run twice without duplicate side effects.
- Job crash after DB mutation does not corrupt state.
- Job crash before ledger send retries safely.
- Paid send creates one credit ledger entry per attempted recipient.
- Failed send creates operator notification.
- Waitlist offer expiry never loses FIFO order.
- Export job cannot run for actor whose permission was removed before execution.

