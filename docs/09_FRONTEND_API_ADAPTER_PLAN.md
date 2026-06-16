# Frontend API Adapter Plan

Status: plan for replacing mock-state frontends with backend API slice by slice.
Goal: keep current screens stable while data moves from mock modules to generated API clients.

## Principles

- Do not rewrite screens while wiring API unless a screen contract is wrong.
- Each frontend data module gets a mock adapter and API adapter behind one interface.
- Switch one flow at a time.
- Keep loading, empty, error, and permission states visible during review.
- Generated API client is the only transport dependency used by frontends.
- Consumer and operator sessions remain origin-isolated.

## Adapter Shape

Each feature adapter should expose:

- `get...` read methods returning screen-ready data.
- command methods for mutations.
- `allowedActions` or backend-provided action flags where permissions/package gates affect UI.
- typed error mapping into UI states.

Do not let components call `fetch` directly.

## Environment Flags

Add per-app environment flags when implementation starts:

- `NEXT_PUBLIC_API_BASE_URL`
- `NEXT_PUBLIC_DATA_MODE=mock|api`
- Optional per-flow flags such as `NEXT_PUBLIC_BOOKING_DATA_MODE`

Default during migration:

- Mock remains default until that flow passes backend acceptance.
- API mode can be enabled locally per flow.

## Consumer Adapter Map

| Current module/screen | Adapter responsibility | Backend endpoints |
| --- | --- | --- |
| `lib/patient/clinic.ts`, `/c/[slug]` | Clinic public page data, specialty filter, report clinic | `/public/clinics/{slug}`, `/public/clinics/{slug}/availability-summary`, `/public/clinic-reports` |
| `lib/patient/doctor.ts`, `/dr/[slug]` | Doctor public page and clinic rows | `/public/doctors/{slug}` |
| `lib/patient/booking.ts`, `/c/[slug]/book` | Session, branch/service/slot steps, holds, patient draft, OTP, confirm, waitlist | `/public/booking-sessions...`, `/public/waitlist` |
| `lib/patient/manage.ts`, `/m/[token]` | Manage states, cancel, reschedule, review | `/manage/{token}...` |
| `lib/patient/manage.ts`, `/a/[clinic]` | Arrival instructions and check-in | `/arrival/{clinic_slug}...` |
| `lib/patient/manage.ts`, `/w/[token]` | Waitlist offer read/claim | `/waitlist-offers/{token}...` |
| `lib/patient/profile.ts`, `/patient*` | Login, profile, dependents, privacy, erasure | `/patient/auth...`, `/patient/profile`, `/patient/privacy`, `/patient/erasure-requests` |
| `lib/patient/whatsapp.ts`, `/wa` | Ledger-backed patient thread | notification ledger read endpoint to add when slice starts |

## Operator Adapter Map

| Current module/screen | Adapter responsibility | Backend endpoints |
| --- | --- | --- |
| `lib/auth/*`, `/login*` | OTP auth, recovery, session | `/auth/otp/request`, `/auth/otp/verify`, `/auth/recovery/*` |
| `lib/mock/seed.ts`, `/clinics` | Clinic switcher and membership cards | `/operator/clinics` |
| onboarding route | Step state and completion | `/operator/onboarding`, `/operator/onboarding:complete` |
| today route | Day stats, banners, expected arrivals | `/operator/clinics/{clinic_id}/today` |
| queue route and walk-in drawer | Session, queue, call next, seen/no-show, walk-in, delay | `/operator/sessions...` |
| bookings route and detail drawer | Booking list/detail/actions, holds | `/operator/clinics/{clinic_id}/bookings`, `/operator/bookings/{booking_id}...` |
| schedule route | Rules, exceptions, closures, requests | `/operator/clinics/{clinic_id}/schedule`, `/operator/closures` |
| patients routes | List/detail/edit/notes/instructions/erasure | `/operator/clinics/{clinic_id}/patients`, `/operator/patients/{patient_id}...` |
| waitlist route | FIFO list and mutations | `/operator/clinics/{clinic_id}/waitlist` |
| requests route | Request list/execute/decline | `/operator/clinics/{clinic_id}/requests`, `/operator/requests/{request_id}...` |
| services route | Catalog and doctor-service mapping | `/operator/clinics/{clinic_id}/services`, `/operator/services/{service_id}` |
| team route | Members, invites, removal | `/operator/clinics/{clinic_id}/team`, `/operator/clinics/{clinic_id}/team-invites` |
| reviews route | Reviews and abuse reports | `/operator/clinics/{clinic_id}/reviews`, `/operator/reviews/{review_id}/reports` |
| settings route | Clinic settings and notification center | `/operator/clinics/{clinic_id}/settings` |
| subscription route | Package, credits, hot actions | `/operator/clinics/{clinic_id}/subscription`, `/operator/hot-actions/otp/*` |
| reports route | Report reads and CSV export | `/operator/clinics/{clinic_id}/reports/{report_key}` |
| audit route | Audit and data export | `/operator/clinics/{clinic_id}/audit`, `/operator/clinics/{clinic_id}/exports` |
| account route | Own account/recovery | `/operator/account` |

## Migration Order

1. API client generation and shared error mapper.
2. Operator auth and clinic switcher.
3. Onboarding.
4. Public clinic/doctor reads.
5. Booking funnel.
6. Manage link and patient profile.
7. Queue and today.
8. Operator bookings and schedule.
9. Patients and waitlist.
10. Services, team, requests, settings.
11. Billing, reports, audit.

Reasoning:

- Auth and clinic switcher establish session/tenant context.
- Public reads are low-risk and unlock booking.
- Booking/manage/queue prove core product value.
- Back-office screens follow once operational state exists.

## Error Mapping

| API status | UI behavior |
| --- | --- |
| `400` or `422` | Show field or form-level validation. |
| `401` | Route to login or OTP step. |
| `403` | Show permission or suspended/read-only explanation. |
| `404` | Show not found/expired/cross-tenant-safe state. |
| `409` | Show conflict resolution: refresh slots, reload booking, or explain blocked action. |
| `429` | Show retry countdown for OTP/rate limits. |
| `500` | Show safe error with request id. |

## Permission and Package UI Contract

For operator reads that feed action-heavy screens, API responses should include:

- `allowed_actions`: stable action keys the current actor may execute.
- `denied_reasons`: optional map for visible disabled actions.
- `package_gates`: required package where applicable.
- `credit_state`: enough to render floor/grace/send blocking.

Screens should not reconstruct backend RBAC from role names once API mode is enabled.

## Data Shape Compatibility Checklist

Before switching a screen:

- Every mock field used by the component has API equivalent or adapter derivation.
- Empty arrays are returned as arrays, not omitted.
- Dates are ISO strings with timezone behavior documented.
- Money is integer minor units plus display currency.
- Localized names use explicit `ar`/`en` fields or adapter maps.
- Phone numbers are E.164 for logic and separately formatted in UI.
- Backend action flags replace dev role assumptions.

## Rollback Plan

Every migrated flow keeps:

- mock adapter implementation.
- API adapter implementation.
- data-mode flag.

If an API slice blocks demo/review:

1. Flip that flow back to mock mode.
2. Keep generated client and types in place.
3. File backend bug against the endpoint contract.
4. Do not patch UI with one-off fake data in API mode.

## Adapter Acceptance

A flow is fully migrated when:

- Frontend route works in mock and API mode.
- API mode passes the screen acceptance criteria in `04_SCREEN_ACCEPTANCE_CRITERIA.md`.
- Contract test covers the adapter's expected response.
- No component imports mock seed data directly for that flow.
- Loading, empty, error, permission, and package-gated states are verified.

