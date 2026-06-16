# State Machines and Invariants

Status: backend implementation guardrails.
Purpose: centralize product laws that must not be rediscovered during each flow.

## Error and Tenant Invariants

- Missing or invalid auth returns `401`.
- Authenticated but unauthorized action on known resource returns `403`.
- Cross-tenant resource access returns `404`, never `403`.
- Business conflicts and stale state transitions return `409`.
- Validation failures return `422` when JSON is syntactically valid.
- Every error body includes `request_id`.
- Tenant-owned DB work runs after `SET app.tenant_id`.
- Suspended tenants allow reads and block mutations with `403`.
- Archived tenants are unlisted; data remains through retention policy.

## OTP State Machine

States:

```text
Created -> Verified
Created -> AttemptFailed -> Created
Created -> Locked
Locked -> Created after lockout
Created -> Expired
Created -> Consumed
```

Rules:

- OTP is 6 digits.
- Accept Arabic-Indic digits and normalize before validation.
- 5 attempts per 5 minutes.
- After 3 failed lockouts, lock for 1 hour.
- Booking funnel must restart after the 1-hour lockout path is exhausted.
- OTP is weight `0` and cannot be disabled by package or tenant setting.
- Dev OTP is `123456`.
- OTP challenges are single-use.

## Booking State Machine

Canonical states:

```text
PencilHeld -> AwaitingOTP -> AwaitingConfirm -> Confirmed -> Reminded -> CheckedIn -> InConsultation -> Seen
Confirmed -> CancelledByPatient
Confirmed -> CancelledByClinic
Confirmed -> Rescheduled
Confirmed -> NoShow
CheckedIn -> InConsultation
CheckedIn -> NoShow
InConsultation -> Seen
```

Rules:

- Public funnel pins clinic and doctor at session creation.
- No doctor picker exists inside the booking funnel.
- A booking holds one service.
- Patient pencil hold lasts 10 minutes.
- A confirmed booking stores service price snapshot.
- Patient self-cancel and self-reschedule cutoff is 120 minutes.
- Staff single cancel/reschedule can bypass patient cutoff, but must use patient-touch category B.
- No overlap per person; two dependents may share a time if they are different people.
- Anti-hoarding limit is about 3 active bookings per phone/clinic/day.
- Concurrent slot confirmation must produce one success and one `409`.
- Doctors never cancel, reschedule, or reassign bookings.

## Hold Conflict Matrix

| Existing state | New patient pencil hold | New operator hold | New confirmed booking |
| --- | --- | --- | --- |
| Free slot | allowed | allowed | allowed |
| Patient pencil hold | same session may refresh; other patient denied | denied | same session only |
| Operator hold | denied unless released/expired | same actor may refresh | denied unless released/expired |
| Confirmed booking | denied | denied | denied |
| Closure/vacation | denied | denied | denied |

Rules:

- Patient pencil hold wins over operator hold attempts.
- Operator hold lasts 15 minutes.
- Expired holds are ignored by availability but retained for audit/debug.
- Recurring soft-lock rules are deferred with recurring patients.

## Queue State Machine

Session states:

```text
NotStarted -> Live -> Closing -> Closed
Live -> ForceClosed
```

Queue entry states:

```text
Expected -> CheckedIn -> Waiting -> InConsultation -> Seen
Expected -> NotArrived
Waiting -> NoShow
Waiting -> Cancelled
InConsultation -> Seen
```

Rules:

- Clinic/session never auto-starts.
- Reception cannot start or close a clinic session.
- Owner, manager, and own doctor can start/close according to permission.
- Only one in-consultation entry per doctor/session.
- `call-next` is FIFO unless an authorized queue reorder already changed order.
- Lobby/public displays must never show names; lobby TV is deferred.
- Patient manage page can show own ticket and now-serving ticket after check-in/session start.
- Walk-in skip OTP creates no patient messages until phone is verified.

## Waitlist State Machine

Entry states:

```text
Active -> Offered -> Claimed -> Booked
Active -> Removed
Offered -> Expired -> Active or Skipped
Active -> CancelledByPatient
```

Rules:

- FIFO per tenant, doctor, service/day where applicable.
- One active entry per person/doctor/day.
- Confirmed appointments are never displaced by waitlist.
- Claim window is 30 minutes.
- Offer expiry rolls to next eligible entry by system job.
- No manual refill button exists.
- Waitlist is Pro+ in the built MVP.

## Patient Privacy and Erasure

Rules:

- Clinics cannot see a patient's other clinics.
- Internal notes never appear in patient-facing surfaces.
- Patient-facing instructions are the only doctor-written text patients see.
- Erasure is anonymize-in-place, not destructive deletion of history.
- Future booking blocks erasure in the affected scope.
- Operator-assisted erasure requires patient OTP on the patient's phone.
- Past visits remain as anonymous shells for truthful reporting.
- Reviews remain attributed to an anonymous patient after erasure.

## Review Invariants

- One review per seen appointment.
- Review has doctor rating and clinic rating.
- Clinic can never delete a review.
- Clinic can report abuse.
- Patient edit window is enforced by backend.
- Public pages show published reviews only.

## Patient-Touch Category Rules

| Category | Backend requirement |
| --- | --- |
| A SAFE-silent | Mutate without patient message; audit if operationally relevant. |
| B ALERT-modal | Require affected-patient list, cost preview, notification decision, and audit. |
| C PREVENT | Block with reason and next step. |
| D SYSTEM-excepted | No human button; job owns transition and ledger/audit. |

Actions:

- Patient edit is A.
- Booking cancel/reschedule/reassign is B.
- Future-booking erasure block is C.
- Waitlist FIFO offer is D.

## Credit and Package Invariants

- Self-booking is available on every tier.
- OTP is available on every tier and weight `0`.
- Automated WhatsApp is paid-tier value.
- Free tier never gets automated WhatsApp except OTP.
- Credit exhaustion never downgrades tier.
- Credit floor blocks paid sends only.
- Core booking, OTP, queue, and manage links continue at credit floor.
- Failed WhatsApp delivery is still charged as an attempted paid send.
- Marketing send machinery is deferred.
- Annual billing and recharge packs are deferred.

## Request Escalation Invariants

- Below-permission booked-date changes create requests.
- Request execution revalidates current context and affected patients.
- Requester and executor are both recorded.
- Decline requires a note.
- Stale requests may re-ping, but never execute automatically.

## Audit Invariants

Audit rows must include:

- `tenant_id` where applicable.
- actor user or system actor.
- action key.
- target type and id.
- request id.
- patient-touch category when applicable.
- credit cost preview/result when applicable.
- before/after state for sensitive transitions.

Always audit:

- Auth recovery, phone change, hot action OTP.
- Team and role changes.
- Patient-touch mutations.
- Walk-in skip OTP.
- Queue start/close/force-close/call/seen/no-show.
- Patient notes, instructions, erasure.
- Service delete/hide and schedule changes.
- Billing changes, report export, full data export.

