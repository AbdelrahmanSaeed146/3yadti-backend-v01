# Backend Test Strategy

Status: required test model for MVP backend implementation.
Model: service-integration heavy, with targeted unit tests for state machines.

## Test Layers

| Layer | Purpose | Required for each flow |
| --- | --- | --- |
| Typecheck | catch structural issues | yes |
| Unit tests | pure state machines, permissions, validators | yes for complex rules |
| API tests | Hono route request/response behavior | yes |
| DB integration tests | Drizzle queries, migrations, constraints, RLS | yes for tenant data |
| Job tests | pg-boss handlers and retry/idempotency | when flow has async work |
| Contract tests | generated client shape and frontend adapter expectations | before connecting frontend |
| E2E smoke | golden paths through frontend/API | after adapter switch |

## Global Test Data

Seed these fixtures in integration tests:

- Tenant A active clinic, Tenant B active clinic.
- Owner, manager, reception, doctor membership.
- Patient account with verified phone.
- Dependent linked to patient account.
- Doctor with service and availability.
- Free, Starter, Pro, Premium package records.
- Credit account above floor and at floor.
- Confirmed appointment, checked-in appointment, seen appointment.
- Active waitlist entry and offer.

## Foundation Tests

- `GET /health` returns `200`, service name, and `X-Request-Id`.
- Unknown route returns shared error envelope.
- Validation errors include field details.
- `app.tenant_id` is set before tenant-owned queries.
- Tenant A cannot read Tenant B data.
- Suspended tenant permits reads and denies mutations.
- Audit helper writes request id and actor.

## Auth Tests

- OTP request accepts normalized phone and Arabic-Indic digits.
- OTP verify succeeds with dev code in development.
- OTP fails with wrong code and increments attempts.
- OTP locks after configured attempts.
- Consumed OTP cannot be reused.
- Operator session and patient session are origin/surface separated.
- Recovery request returns generic response for known and unknown accounts.

## RBAC Tests

For every operator mutation:

- Owner allowed where matrix says `all`.
- Manager allowed where matrix says `all`.
- Reception allowed only for front-desk/single actions.
- Doctor allowed only for own scope.
- Doctor forbidden from cancel/reschedule/reassign.
- Cross-tenant actor receives `404`.
- Known-resource forbidden actor receives `403`.

Permission regression tests must cover every permission key in `02_ROLES_AND_PERMISSIONS.md`.

## Booking Tests

- Clinic and doctor are pinned at booking-session creation.
- Service list only includes services for pinned doctor.
- Slot hold expires after 10 minutes.
- Operator hold cannot override patient pencil hold.
- Confirmed booking stores price snapshot.
- Concurrent confirm on same slot yields one success and one `409`.
- Logged-in patient skips booking OTP.
- Guest patient must verify OTP.
- Dependent booking creates/links dependent and uses guardian phone.
- Overlap block works per person.
- Anti-hoarding blocks limit breach.
- Full day exposes waitlist only for eligible tier.

## Manage/Profile Tests

- Manage token works before and after visit until expiry.
- Expired manage token returns safe expired state.
- Patient cancel/reschedule blocked inside 120-minute cutoff.
- Cancel frees slot and queues waitlist refill job.
- Review requires seen appointment.
- Second review for same appointment blocked.
- Review edit window enforced.
- Arrival check-in requires arrival token or operator action.
- Profile never leaks other clinic data to clinic users.
- Erasure with future booking is blocked.
- Erasure anonymizes in place.

## Queue Tests

- Session cannot auto-start.
- Reception cannot start session.
- Doctor starts only own session.
- Call next respects FIFO.
- Only one in-consultation per doctor/session.
- Mark seen transitions appointment and queue entry.
- Mark no-show allowed by permission.
- Walk-in skip OTP writes audit and no message.
- Delay broadcast respects doctor own-scope exception.
- Force close is owner/manager only and bulk patient-touch.

## Operator Back Office Tests

- Patient list respects own-scope for doctor.
- Phone visibility follows `patient.view_phone`.
- Internal notes never appear on patient endpoints.
- Patient-facing instructions appear on patient endpoints.
- Service delete blocked by future booking.
- At least one active service remains.
- Team invite creates or links loginable account.
- Request execution revalidates current affected patients.
- Review abuse report creates compliance record.
- Settings mutation denied for reception/doctor.
- Branch management denied below Premium.

## Billing, Reports, Audit Tests

- OTP feature cannot be disabled.
- Credit floor blocks paid sends only.
- Tier does not downgrade on credit exhaustion.
- Hot actions require fresh OTP.
- Reports use price snapshots.
- Reports export requires `reports.export`.
- Audit scopes: owner full, manager/reception today, doctor own-today.
- Full data export is owner-only, OTP-gated, audited, and creates export job.

## Job Tests

- Expired patient holds release without deleting history.
- Expired operator holds release.
- Waitlist offer expiry rolls to next entry.
- Notification job retries after simulated crash.
- Duplicate job execution is idempotent.
- Failed WhatsApp ledger row creates operator notification and credit ledger entry when paid.
- Data export job completes and records file metadata.

## Frontend Contract Tests

Before switching a screen from mock to API:

- API response has every field the screen needs.
- Empty response shape matches current mock empty state.
- Loading and error states are manually verified.
- Permission-disabled actions match backend `allowed_actions`.
- Package-gated actions include reason and required tier.
- Generated client compiles in both frontend apps.

## Golden Path Smoke Tests

Run after each major slice:

1. Patient books from clinic page, verifies OTP, receives manage link.
2. Owner completes onboarding and sees today page.
3. Clinic starts session, checks in patient, calls next, marks seen.
4. Patient reviews a seen visit.
5. Reception reschedules one booking through patient-touch modal.
6. Doctor requests booked schedule change; manager executes.
7. Patient erasure is blocked with future booking, then succeeds after cancellation.
8. Owner views subscription, runs hot OTP, and starts data export.

## Non-Functional Targets

- Public reads p95 under 300ms on seeded MVP-size data.
- Operator list reads p95 under 500ms with realistic clinic day.
- Booking confirm transaction is safe under concurrent attempts.
- API test suite for a slice runs under 2 minutes locally.
- Full backend CI excluding browser E2E should stay under 10 minutes.
- No high or critical npm audit findings.

