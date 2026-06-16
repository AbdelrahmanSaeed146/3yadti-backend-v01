# Seed Data and Dev Fixtures

This document defines the MVP seed data needed for backend implementation, local demos, QA, and frontend adapter migration. Keep seeds small, deterministic, and realistic enough to exercise rules.

## Seed Principles

- Seeds exist to test flows, not to create a fake production dataset.
- Every fixture has a purpose tied to a screen, endpoint, permission, or state machine.
- IDs should be stable in local/test fixtures when possible.
- Phone numbers and emails must be clearly fake.
- OTP in local/test is always `123456`.
- WhatsApp delivery stays in ledger/simulator mode.
- Seed scripts must be idempotent.
- Test fixtures should be resettable without manual cleanup.

## Seed Tenants

Create two active tenant fixtures to prove tenant isolation.

| Tenant | Purpose |
| --- | --- |
| `clinic_alpha` | primary demo clinic with full MVP data |
| `clinic_beta` | isolation clinic with minimal data |

`clinic_alpha` should include:

- one clinic profile with public slug.
- one active branch.
- one active service.
- two doctors.
- one owner, one manager, one reception user, one doctor user.
- active package state with WhatsApp automation enabled for paid-flow tests.

`clinic_beta` should include:

- one clinic profile.
- one branch.
- one service.
- one owner.
- enough data to prove cross-tenant access returns `404`.

## Seed Users and Auth

Operator users:

| Role | Purpose |
| --- | --- |
| Owner | full clinic control |
| Manager | reports, team, settings, patient-touch approvals |
| Reception | day operations, booking, queue, patient handling |
| Doctor | own schedule, own queue, own delay broadcast exception |

Patient users:

- returning patient with profile.
- returning patient with dependent.
- new phone with no patient profile.

Admin fixture:

- email/password seed remains `ahmed@test.com` / `1234` for founder-only admin scope.
- Do not use admin auth in 3yadti consumer/operator flows.

Auth fixture rules:

- All operator/patient OTP verification uses `123456` in local/test.
- Lockout scenarios are created by tests, not global seeds.
- Invite-created practitioners must have loginable accounts.

## Roles and Permissions

Seed:

- role catalog from `02_ROLES_AND_PERMISSIONS.md`.
- permission catalog from `docs/reference/PERMISSIONS_SEED_CATALOG.md`.
- membership rows for owner, manager, reception, and doctor.
- doctor membership linked to practitioner profile.

Fixture scenarios:

- reception can create booking but cannot change package.
- doctor can view own schedule but not all clinic reports.
- manager can approve hot actions when required.
- cross-tenant membership cannot see another clinic.

## Clinic Catalog Fixtures

Clinic:

- public slug.
- public display name.
- primary specialty.
- contact phone.
- timezone.
- locale defaults.
- booking policy defaults.

Branch:

- address fields.
- map/location fields when available.
- active flag.

Doctors:

- public doctor slug.
- display name.
- specialties.
- linked services.
- availability windows.
- public profile enabled.

Services:

- mandatory service present after onboarding.
- duration.
- buffer rules if supported.
- visibility flag.
- branch/doctor eligibility.

## Availability Fixtures

Create enough schedule data for:

- today with open slots.
- tomorrow with open slots.
- one fully booked day.
- one closed day.
- one doctor with no availability.
- one service unavailable at a branch.

Hold fixtures:

- one active patient hold.
- one expired hold for worker tests.
- one operator hold.

Do not seed overlapping confirmed appointments unless the test explicitly needs invalid historical data.

## Booking Fixtures

Booking states:

| State | Purpose |
| --- | --- |
| `confirmed` | manage link, today, schedule, reports |
| `cancelled_by_patient` | history and waitlist release |
| `cancelled_by_operator` | audit and patient-touch |
| `rescheduled` | manage link and audit trail |
| `no_show` | queue/reporting |
| `completed` | review request and patient history |

Required cases:

- upcoming confirmed booking with manage token.
- booking inside cancel/reschedule cutoff.
- booking outside cutoff.
- booking with dependent patient.
- booking created by operator.
- booking created by public self-booking.

## Queue Fixtures

Create one manually started clinic day with:

- checked-in entry.
- waiting entry.
- called entry.
- serving entry.
- delayed doctor state.
- completed entry.
- no-show entry.

Rules:

- Check-in represents physical QR/reception action only.
- No fixture should imply self-check-in from manage link.
- Queue actions must map to patient-touch categories in `06_STATE_MACHINES_AND_INVARIANTS.md`.

## Waitlist Fixtures

Create:

- FIFO waitlist entries for a full slot.
- one active offer with future expiry.
- one expired offer for worker tests.
- one claimed offer history.
- one declined offer history.

Rules:

- Confirmed appointments are never displaced.
- Offer expiry defaults to 30 minutes.
- FIFO order is preserved by database ordering and worker logic.

## Patient and Privacy Fixtures

Patients:

- adult patient with full profile.
- adult patient with dependent.
- patient with minimal profile from booking.
- patient with consent history.

Privacy:

- data export request.
- deletion/anonymization request in pending state.
- completed anonymization audit record for a safe historical fixture.

Rules:

- Do not store real patient PII in seeds.
- Tests should assert PII is not written to logs.

## Reviews Fixtures

Create:

- completed appointment eligible for review.
- published review.
- hidden/moderated review.
- edited review.

Rules:

- Reviews require completed appointments.
- Patient review edit route must be token-bound.

## Notifications and Ledger Fixtures

Create ledger rows for:

- OTP challenge.
- booking confirmation.
- reschedule.
- cancellation.
- queue call.
- waitlist offer.
- failed delivery.

Rules:

- Ledger entries are local/test only.
- Paid sends create credit ledger attempts when package rules apply.
- Failed sends create operator notification center entries.

## Billing and Package Fixtures

Create:

- free package tenant state.
- paid package tenant state.
- credit balance row.
- credit ledger debit.
- grace warning state.

Rules:

- Online self-booking remains available on free tier.
- WhatsApp automation is package-gated.
- OTP is always enabled and not credit-weighted.
- No patient payments or manual payment recording in MVP.

## Requests and Audit Fixtures

Requests:

- pending request.
- approved request.
- declined request.
- stale request for re-ping worker.

Audit:

- auth change.
- membership/permission change.
- booking change.
- queue change.
- patient-touch action.
- settings/package change.
- export/privacy action.

Audit rows should include actor, tenant, action, target, timestamp, request id, and relevant metadata.

## Reset Strategy

Local reset should support:

```bash
npm run db:migrate
npm run db:seed
```

When `db:seed` is added:

- it must be idempotent.
- it must be safe to run multiple times locally.
- it must not run automatically in production.
- it must print the seeded clinic slugs, phones, and test users.

Test reset should prefer:

- transaction rollback per test where possible.
- isolated tenant fixtures for RLS tests.
- deterministic clocks for time-sensitive booking/queue/waitlist tests.

## QA Smoke Fixture Map

| QA path | Required fixtures |
| --- | --- |
| Consumer booking happy path | public clinic, service, doctor, open slot, patient OTP |
| Consumer manage cancel/reschedule | upcoming booking with manage token |
| Patient profile | patient user with booking history and dependent |
| Operator login | operator users for all roles |
| Today screen | started clinic day, appointments, queue entries |
| Queue screen | waiting/called/serving/delayed/no-show states |
| Schedule screen | open slots, full day, closed day |
| Patients screen | patient list, dependent, privacy request |
| Waitlist screen | FIFO entries and active offer |
| Team screen | role catalog, invite-created practitioner |
| Requests screen | pending/stale/approved/declined requests |
| Reports screen | booking, queue, revenue/package-free metrics as applicable |
| Settings/subscription | free and paid tenant states |
| Audit screen | representative audit rows |

## Seed Completion Checklist

- [ ] Two tenants prove isolation.
- [ ] All four operator roles can log in.
- [ ] Patient OTP and operator OTP use `123456`.
- [ ] At least one full public booking can be completed.
- [ ] At least one manage link can cancel and reschedule.
- [ ] Queue states cover today and queue screens.
- [ ] Waitlist FIFO and expiry can be tested.
- [ ] Package gates can be tested on free and paid tenants.
- [ ] Notification ledger has success, skipped, and failed examples.
- [ ] Audit rows exist for all hot action categories.
