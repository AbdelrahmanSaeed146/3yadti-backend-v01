# Backend Implementation Plan - Flow by Flow

Status: Draft for backend build execution.
Scope: built MVP consumer and operator surfaces only.
Sources: product docs, reference constants, permission catalog, frontend route map, and current backend scaffold.

## Operating Rules

- Build vertical slices in frontend flow order, not horizontal layers.
- Every slice must include Drizzle schema changes, migration, services, routes, OpenAPI metadata, tests, and frontend adapter notes.
- Keep `/v1` as the only public API version boundary.
- Use the shared error envelope with `request_id`.
- Tenant routes must resolve the tenant, set `app.tenant_id`, then query through RLS.
- Cross-tenant missing rows return `404`; known-resource permission denial returns `403`.
- Operator and patient auth use phone plus OTP in dev, with OTP code `123456`.
- WhatsApp is a local ledger/simulator for MVP development.
- Deferred in this doc: founder admin, marketing send machinery, recurring patients, lobby TV, annual billing, recharge packs.

## Flow 0 - Backend Foundation

Goal: make the API skeleton production-shaped before product flows attach.

Frontend screens: none.
Backend modules: config, app, errors, request context, tenant context, DB client, job client, OpenAPI.
Tables: `tenants`, `users`, `user_phones`, `roles`, `permissions`, `role_permissions`, `clinic_memberships`, `otp_challenges`, `audit_logs`, `idempotency_keys`.
Endpoints: `GET /health`, `GET /openapi.json`, `GET /v1`.
Jobs: pg-boss boot and queue catalog only.

Implementation steps:
1. Keep strict TypeScript, Zod validation, OpenAPI route metadata, and app/request tests green.
2. Add seed migrations for constants, roles, permissions, packages, specialties, and credit weights.
3. Add integration-test DB harness before product mutations.
4. Add RLS proof test: tenant A cannot read tenant B with `SET app.tenant_id`.

Done:
- Typecheck, tests, build, and audit pass.
- Every response has `X-Request-Id`.
- A failing route returns the shared error envelope.
- RLS behavior is proven by tests before tenant data expands.

## Flow 1 - Operator Auth and Clinic Onboarding

Goal: allow an owner/operator to authenticate, create a clinic, complete onboarding, and land in the operator PWA.

Frontend screens:
- `/login`, `/login/verify`, `/login/recover`, `/login/recover/new-phone`
- `/register`, `/welcome`, `/onboarding`, `/clinics`

Backend modules: auth, identity, tenants, onboarding, catalog seed readers, billing starter state, audit.
Tables:
- Identity: `users`, `user_phones`, `user_emails`, `auth_sessions`, `otp_challenges`, `recovery_challenges`
- Tenant: `tenants`, `clinics`, `branches`, `clinic_memberships`
- Catalog: `specialties`, `doctors`, `doctor_specialties`, `services`, `doctor_services`, `availability_rules`; `clinic_specialties` is legacy/cache only, not the specialty source of truth.
- Billing: `subscriptions`, `credit_accounts`, `promo_redemptions`
- Audit: `audit_logs`

Endpoints:
- `POST /v1/auth/otp/request`
- `POST /v1/auth/otp/verify`
- `POST /v1/auth/recovery/request`
- `POST /v1/auth/recovery/verify`
- `GET /v1/operator/clinics`
- `POST /v1/operator/clinics`
- `GET /v1/operator/clinics/{clinic_id}/onboarding`
- `GET /v1/operator/clinics/{clinic_id}/branches`
- `POST /v1/operator/clinics/{clinic_id}/branches`
- `GET /v1/operator/clinics/{clinic_id}/doctors`
- `POST /v1/operator/clinics/{clinic_id}/doctors`
- `GET /v1/operator/clinics/{clinic_id}/services`
- `POST /v1/operator/clinics/{clinic_id}/services`
- `GET /v1/operator/clinics/{clinic_id}/doctors/{doctor_id}/services`
- `PUT /v1/operator/clinics/{clinic_id}/doctors/{doctor_id}/services`
- `GET /v1/operator/clinics/{clinic_id}/doctors/{doctor_id}/availability-rules`
- `PUT /v1/operator/clinics/{clinic_id}/doctors/{doctor_id}/availability-rules`
- `POST /v1/operator/onboarding:complete` is deferred until go-live/publish gating.

Jobs:
- Write OTP and invite messages to the WhatsApp/team ledger.
- Expire OTP and recovery challenges.

Tests:
- OTP attempt limits, lockout, Arabic-Indic digit normalization.
- One human with the same phone reuses the same account.
- Onboarding cannot complete without at least one doctor, one service, and hours.
- Inviting/creating a practitioner creates a loginable account.

Done:
- Owner can create a clinic from an empty account.
- Clinic switcher lists memberships and pending invites.
- Onboarding persists each step and resumes correctly.
- Completed clinic has branch, doctors with primary specialties, services, doctor-service mappings, availability, subscription shell, and owner membership.
- Owner-as-doctor onboarding links the owner user account to the created doctor.
- Public clinic specialties are derived from active doctors and active service mappings.

## Flow 2 - Public Discovery Pages

Goal: power public clinic and doctor pages from real tenant data.

Frontend screens:
- `/`
- `/get-started`
- `/c/[slug]`
- `/dr/[slug]`

Backend modules: public clinics, public doctors, specialties, reviews, SEO discovery data.
Tables: `clinics`, `branches`, `doctors`, `doctor_specialties`, `services`, `doctor_services`, `availability_exceptions`, `reviews`, `review_reports`.

Endpoints:
- `GET /v1/public/clinics/{slug}`
- `GET /v1/public/clinics/{slug}/availability-summary`
- `GET /v1/public/doctors/{slug}`
- `POST /v1/public/clinic-reports`

Jobs:
- None for first slice.

Tests:
- Unlisted/suspended/archived clinics do not expose bookable slots.
- Doctor page aggregates reviews across clinics without leaking private clinic data.
- Clinic page filters by doctor/service-derived specialty and keeps doctor/clinic pinned for booking links.

Done:
- Public pages can render without mock data.
- Public responses include only customer-safe fields.
- Report clinic creates a compliance/audit entry without requiring login.

## Flow 3 - Patient Booking Funnel

Goal: let a guest or logged-in patient book a real appointment with slot holds, OTP, dependents, and waitlist fallback.

Frontend screens:
- `/c/[slug]/book`
- `/dr/[slug]` clinic entry into the same funnel
- `/wa`

Backend modules: availability, holds, bookings, patient identity, dependents, OTP, notification ledger, waitlist.
Tables:
- `booking_sessions`, `appointment_holds`, `appointments`, `appointment_state_events`
- `patients`, `patient_phones`, `dependents`, `patient_consents`
- `notification_messages`, `whatsapp_ledger`
- `waitlist_entries`

Endpoints:
- `POST /v1/public/booking-sessions`
- `GET /v1/public/booking-sessions/{session_id}`
- `GET /v1/public/booking-sessions/{session_id}/slots`
- `POST /v1/public/booking-sessions/{session_id}/holds`
- `DELETE /v1/public/booking-sessions/{session_id}/holds/{hold_id}`
- `PATCH /v1/public/booking-sessions/{session_id}/patient`
- `POST /v1/public/booking-sessions/{session_id}/otp/request`
- `POST /v1/public/booking-sessions/{session_id}/otp/verify`
- `POST /v1/public/booking-sessions/{session_id}:confirm`
- `POST /v1/public/waitlist`

Jobs:
- Release expired pencil holds after 10 minutes.
- Write OTP, confirmation, and waitlist ledger messages.
- Refill freed slots from waitlist FIFO.

Tests:
- No doctor picker inside funnel; clinic and doctor are pinned at session creation.
- Logged-in patient skips booking OTP.
- Dependents add patient details inline and no second OTP is required.
- No overlap is allowed per person, not per phone.
- Anti-hoarding limit blocks the fourth active booking per phone/clinic/day.
- Full day offers waitlist only when the tier allows it.

Done:
- Confirmed booking has price snapshot, manage token, queue ticket seed, consent state, and notification ledger row.
- Expired hold cannot confirm.
- Concurrent confirmation of same slot yields one success and one `409`.

## Flow 4 - Manage Link, Arrival, Review, and Patient Profile

Goal: support self-service after booking without forcing app signup.

Frontend screens:
- `/m/[token]`
- `/m/[token]/reschedule`
- `/m/[token]/review`, `/m/[token]/review/edit`
- `/a/[clinic]`
- `/w/[token]`
- `/patient`, `/patient/me`, `/patient/privacy`

Backend modules: manage tokens, patient profile, privacy, arrival, reviews, waitlist claim.
Tables:
- `appointment_manage_tokens`, `appointments`, `appointment_state_events`
- `patients`, `patient_clinic_profiles`, `dependents`
- `patient_privacy_preferences`, `patient_erasure_requests`
- `arrival_tokens`, `reviews`, `review_edits`, `waitlist_offers`

Endpoints:
- `GET /v1/manage/{token}`
- `POST /v1/manage/{token}:cancel`
- `GET /v1/manage/{token}/reschedule-options`
- `POST /v1/manage/{token}:reschedule`
- `POST /v1/manage/{token}/reviews`
- `PATCH /v1/manage/{token}/reviews/{review_id}`
- `GET /v1/arrival/{clinic_slug}`
- `POST /v1/arrival/{clinic_slug}:check-in`
- `GET /v1/waitlist-offers/{token}`
- `POST /v1/waitlist-offers/{token}:claim`
- `POST /v1/patient/auth/otp/request`
- `POST /v1/patient/auth/otp/verify`
- `GET /v1/patient/profile`
- `PATCH /v1/patient/profile`
- `PATCH /v1/patient/privacy`
- `POST /v1/patient/erasure-requests`

Jobs:
- Cancel/reschedule notification ledger rows.
- Review invite ledger row after seen appointment.
- Waitlist offer expiry after 30 minutes.
- Erasure anonymization workflow.

Tests:
- Manage token expires 30 days after appointment.
- Patient cancel/reschedule blocked inside 120-minute cutoff with a useful reason.
- Arrival check-in requires the clinic QR or reception action, not the manage link.
- One review per seen booking; edit allowed only inside edit window.
- Erasure blocked by future booking and anonymizes in place after OTP.

Done:
- Patient can manage, arrive, review, and see cross-clinic profile data without clinics seeing each other.
- Privacy switches feed notification eligibility.
- Waitlist claim creates a confirmed appointment or rolls forward on expiry.

## Flow 5 - Operator Today, Queue, and Walk-ins

Goal: make the daily clinic operations real: start clinic manually, run FIFO queue, add walk-ins, and close the session.

Frontend screens:
- `/[clinic]/today`
- `/[clinic]/queue`
- `/offline`

Backend modules: sessions, queue, walk-ins, appointment state machine, SSE/poll fallback, notification ledger, audit.
Tables:
- `clinic_sessions`, `session_doctors`, `queue_entries`, `queue_events`
- `appointments`, `appointment_state_events`
- `walkin_verification_events`, `audit_logs`, `notification_messages`

Endpoints:
- `GET /v1/operator/clinics/{clinic_id}/today`
- `GET /v1/operator/clinics/{clinic_id}/sessions/current`
- `POST /v1/operator/clinics/{clinic_id}/sessions`
- `POST /v1/operator/sessions/{session_id}:close`
- `POST /v1/operator/sessions/{session_id}:force-close`
- `GET /v1/operator/sessions/{session_id}/queue`
- `GET /v1/operator/sessions/{session_id}/queue/events`
- `POST /v1/operator/sessions/{session_id}/queue:call-next`
- `POST /v1/operator/queue-entries/{entry_id}:mark-seen`
- `POST /v1/operator/queue-entries/{entry_id}:mark-no-show`
- `POST /v1/operator/sessions/{session_id}/walk-ins`
- `POST /v1/operator/sessions/{session_id}:delay-broadcast`

Jobs:
- Delay broadcast ledger messages.
- Crash-safe retry for notification ledger sends.
- SSE fallback remains compatible with 60-second polling.

Tests:
- Clinic never auto-starts.
- Reception cannot start clinic.
- Only one in-consultation entry per doctor.
- Doctor can call next and mark seen only for own queue.
- Walk-in skip OTP creates an audit row and no patient messages until verified.
- Force close is manager+ and bulk patient-touch.

Done:
- Queue board state is derived from DB, not local mock state.
- Patient manage/arrival views reflect live queue position.
- Offline shell can reload last cached operator shell but mutations require online API.

## Flow 6 - Operator Bookings and Schedule

Goal: support calendar, booking detail, manual booking, holds, reschedule, cancel, reassign, schedule changes, and closure requests.

Frontend screens:
- `/[clinic]/bookings`
- `/[clinic]/schedule`

Backend modules: bookings, availability, operator holds, patient-touch modal support, requests.
Tables:
- `appointments`, `appointment_state_events`, `appointment_holds`
- `availability_rules`, `availability_exceptions`, `closures`
- `operator_requests`, `notification_messages`, `audit_logs`

Endpoints:
- `GET /v1/operator/clinics/{clinic_id}/bookings`
- `POST /v1/operator/clinics/{clinic_id}/bookings`
- `GET /v1/operator/bookings/{booking_id}`
- `POST /v1/operator/bookings/{booking_id}:check-in`
- `POST /v1/operator/bookings/{booking_id}:cancel`
- `POST /v1/operator/bookings/{booking_id}:reschedule`
- `POST /v1/operator/bookings/{booking_id}:reassign`
- `POST /v1/operator/clinics/{clinic_id}/holds`
- `DELETE /v1/operator/holds/{hold_id}`
- `GET /v1/operator/clinics/{clinic_id}/schedule`
- `PATCH /v1/operator/availability-rules/{rule_id}`
- `POST /v1/operator/closures`

Jobs:
- Release operator holds after 15 minutes.
- Patient-touch ledger messages for cancel/reschedule/reassign.
- Request stale re-ping.

Tests:
- Operator hold cannot override a patient pencil hold.
- Patient cutoff does not block staff single-item changes.
- Doctors never cancel or reschedule bookings.
- Booked schedule changes become requests unless actor is owner/manager.
- Every patient-touch change records category, cost preview decision, and audit.

Done:
- Calendar and detail drawer can read and mutate real bookings.
- Single patient-touch actions generate exactly one notification ledger row when automated send is selected.
- Bulk paths are manager+ only.

## Flow 7 - Patients, Notes, Erasure, and Waitlist

Goal: power patient table/detail, internal notes, patient-facing instructions, phone change, erasure assist, and waiting list management.

Frontend screens:
- `/[clinic]/patients`
- `/[clinic]/patients/[id]`
- `/[clinic]/waitlist`

Backend modules: patients, notes, instructions, phone change, erasure, waitlist.
Tables:
- `patients`, `patient_phones`, `patient_clinic_profiles`, `patient_notes`
- `patient_instructions`, `dependents`, `patient_erasure_requests`
- `waitlist_entries`, `waitlist_offers`, `audit_logs`

Endpoints:
- `GET /v1/operator/clinics/{clinic_id}/patients`
- `GET /v1/operator/patients/{patient_id}`
- `PATCH /v1/operator/patients/{patient_id}`
- `POST /v1/operator/patients/{patient_id}/notes`
- `POST /v1/operator/patients/{patient_id}/instructions`
- `POST /v1/operator/patients/{patient_id}/phone-change/otp`
- `POST /v1/operator/patients/{patient_id}:change-phone`
- `POST /v1/operator/patients/{patient_id}/erasure-requests`
- `GET /v1/operator/clinics/{clinic_id}/waitlist`
- `POST /v1/operator/clinics/{clinic_id}/waitlist`
- `DELETE /v1/operator/waitlist/{entry_id}`

Jobs:
- Patient erasure anonymization.
- Waitlist FIFO offer on freed slot.

Tests:
- Doctor sees only own patients.
- Doctor can see phone for own patients.
- Patient edits are silent category A.
- Instructions are patient-facing and writable only by owner or own doctor.
- Reception can initiate erasure but patient must confirm by OTP.
- Waitlist is FIFO and one active entry per person/doctor/day.

Done:
- Patient surfaces match permission scopes.
- Deleted patients remain as anonymous shells for history and reports.
- Waitlist operations are audit-logged.

## Flow 8 - Services, Team, Requests, Reviews, Settings

Goal: power clinic configuration and operational governance.

Frontend screens:
- `/[clinic]/services`
- `/[clinic]/team`
- `/[clinic]/requests`
- `/[clinic]/reviews`
- `/[clinic]/settings`
- `/[clinic]/account`

Backend modules: catalog, team, requests, reviews, settings, account.
Tables:
- `services`, `doctor_services`, `branch_services`
- `clinic_memberships`, `team_invites`
- `operator_requests`, `request_events`
- `reviews`, `review_reports`
- `clinic_settings`, `payment_methods`, `announcement_strips`, `user_recovery_contacts`

Endpoints:
- `GET /v1/operator/clinics/{clinic_id}/services`
- `POST /v1/operator/clinics/{clinic_id}/services`
- `PATCH /v1/operator/services/{service_id}`
- `DELETE /v1/operator/services/{service_id}`
- `PUT /v1/operator/doctors/{doctor_id}/services`
- `GET /v1/operator/clinics/{clinic_id}/team`
- `POST /v1/operator/clinics/{clinic_id}/team-invites`
- `DELETE /v1/operator/memberships/{membership_id}`
- `GET /v1/operator/clinics/{clinic_id}/requests`
- `POST /v1/operator/requests/{request_id}:execute`
- `POST /v1/operator/requests/{request_id}:decline`
- `GET /v1/operator/clinics/{clinic_id}/reviews`
- `POST /v1/operator/reviews/{review_id}/reports`
- `GET /v1/operator/clinics/{clinic_id}/settings`
- `PATCH /v1/operator/clinics/{clinic_id}/settings`
- `GET /v1/operator/account`
- `PATCH /v1/operator/account`

Jobs:
- Team invite ledger messages.
- Request stale reminders.

Tests:
- At least one active service must remain.
- Service delete is blocked by future bookings; hide is allowed and preserves history.
- Team invite creates a loginable account.
- Owner only can manage team.
- Reviews cannot be deleted by clinic users.
- Doctor schedule change request execution logs requester and executor.

Done:
- Settings and catalog screens can replace mock seed state.
- Requests become the escalation path for lower-permission users.
- Review abuse report goes to compliance queue data.

## Flow 9 - Billing, Credits, Reports, Audit

Goal: make subscription panel, credit ledger, reports, export, and audit log real for MVP depth.

Frontend screens:
- `/[clinic]/settings/subscription`
- `/[clinic]/reports`
- `/[clinic]/audit`

Backend modules: billing, credits, reports, audit, exports, hot action OTP.
Tables:
- `packages`, `package_features`, `feature_flags`, `credit_weights`
- `subscriptions`, `credit_accounts`, `credit_ledger`, `promo_codes`, `promo_redemptions`
- `report_snapshots`, `export_jobs`, `audit_logs`, `hot_action_challenges`

Endpoints:
- `GET /v1/operator/clinics/{clinic_id}/subscription`
- `POST /v1/operator/clinics/{clinic_id}/subscription:upgrade`
- `POST /v1/operator/clinics/{clinic_id}/subscription:downgrade`
- `POST /v1/operator/clinics/{clinic_id}/subscription:cancel`
- `POST /v1/operator/clinics/{clinic_id}/subscription:auto-pay`
- `POST /v1/operator/clinics/{clinic_id}/promo-redemptions`
- `POST /v1/operator/hot-actions/otp/request`
- `POST /v1/operator/hot-actions/otp/verify`
- `GET /v1/operator/clinics/{clinic_id}/reports/{report_key}`
- `POST /v1/operator/clinics/{clinic_id}/reports/{report_key}/exports`
- `GET /v1/operator/clinics/{clinic_id}/audit`
- `POST /v1/operator/clinics/{clinic_id}/exports`

Jobs:
- CSV export generation.
- Data export generation.
- Payment grace countdown notifications.
- Credit ledger sweeps.

Tests:
- OTP has weight zero and cannot be disabled.
- Tier never drops because credits run out.
- At credit floor, paid sends block but core booking/OTP/queue continue.
- Owner-only hot actions require fresh OTP.
- Reports use price snapshots and never recorded patient payments.
- Reception sees today audit only; doctor sees own-today only.

Done:
- Billing UI reflects real subscription and credit state.
- Reports produce consistent on-screen data and CSV jobs.
- Full data export is owner-only, OTP-gated, audited, and founder-notified.

## Global Definition of Done Per Flow

- Schema migration exists and is safe for existing data.
- Route handlers have Zod validation and OpenAPI metadata.
- Route tests cover success, validation failure, auth failure, permission denial, and cross-tenant denial when relevant.
- Service tests cover state-machine transitions and concurrency conflicts.
- All mutations are idempotent where duplicate browser submissions are plausible.
- Audit rows exist for privileged, patient-touch, export, OTP-gated, and destructive actions.
- Notification side effects write to the local ledger before any live provider integration.
- Frontend adapter can be switched from mock to API without changing screen behavior.

