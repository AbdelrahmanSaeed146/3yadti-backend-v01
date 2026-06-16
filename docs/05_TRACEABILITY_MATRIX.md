# Traceability Matrix

Status: master implementation checklist.
Purpose: make it hard to forget a route, flow, endpoint, table, permission, or acceptance criterion.

## How To Use

- During planning: every row must map to one backend flow.
- During implementation: mark the row done only when API, DB, tests, and frontend adapter are complete.
- During review: if a screen is not represented here, backend implementation is incomplete.
- Source screen IDs come from the built route map in the wireframe guide.

## Consumer and Patient Surface

| Frontend route | Screen IDs | Backend flow | Endpoint groups | Primary tables | Acceptance source |
| --- | --- | --- | --- | --- | --- |
| `/` | PUB-03 | Public discovery / owner acquisition | Public package/config reads, app link config | `packages`, `package_features`, `feature_flags` | `04` Owner Landing |
| `/get-started` | owner signup entry | Operator auth/onboarding | Operator auth entry, safe redirect context | `auth_sessions`, `users` | `04` Operator Entry Redirect |
| `/c/[slug]` | PUB-01, M-REPORT | Public discovery pages | `GET /public/clinics/{slug}`, availability summary, report clinic | `clinics`, `branches`, `doctors`, `services`, `doctor_services`, `reviews`, `review_reports` | `04` Clinic Public Page |
| `/dr/[slug]` | PUB-02 | Public discovery pages | `GET /public/doctors/{slug}` | `doctors`, `doctor_specialties`, `clinic_memberships`, `doctor_services`, `reviews` | `04` Doctor Public Page |
| `/c/[slug]/book` | BKG-01..BKG-06, BKG-07, M-OVERLAP, M-CAP | Patient booking funnel | Booking sessions, slots, holds, patient draft, OTP, confirm, waitlist | `booking_sessions`, `appointment_holds`, `appointments`, `patients`, `dependents`, `otp_challenges`, `waitlist_entries`, `notification_messages` | `04` Booking Funnel |
| `/m/[token]` | PSS-01..PSS-04, M-CANCEL | Manage link | Manage read, cancel | `appointment_manage_tokens`, `appointments`, `appointment_state_events`, `queue_entries`, `patient_instructions`, `notification_messages` | `04` Manage Link |
| `/m/[token]/reschedule` | PSS-05 | Manage link | Reschedule options, reschedule | `appointment_manage_tokens`, `appointment_holds`, `appointments`, `appointment_state_events`, `notification_messages` | `04` Patient Reschedule |
| `/m/[token]/review` | PSS-07 | Manage link / reviews | Create review | `reviews`, `review_edits`, `appointments` | `04` Review |
| `/m/[token]/review/edit` | PSS-07 | Manage link / reviews | Update review | `reviews`, `review_edits` | `04` Review |
| `/a/[clinic]` | PSS-06 | Arrival | Arrival read, check-in | `arrival_tokens`, `appointments`, `clinic_sessions`, `queue_entries`, `payment_methods` | `04` Arrival QR |
| `/w/[token]` | PSS-08 | Waitlist claim | Read offer, claim offer | `waitlist_offers`, `waitlist_entries`, `appointment_holds`, `appointments` | `04` Waitlist Claim |
| `/patient` | PRF-01, PRF-02 | Patient profile | Patient OTP, profile read | `auth_sessions`, `patients`, `patient_clinic_profiles`, `appointments`, `reviews`, `waitlist_entries`, `patient_instructions` | `04` Profile Home and Login |
| `/patient/me` | PRF-04, M-DEP, M-PHONE | Patient profile | Profile update, dependent management, phone change | `users`, `user_phones`, `patients`, `dependents`, `otp_challenges` | `04` Profile Basics |
| `/patient/privacy` | PRF-03, M-ERASE, M-ERASE-ALL | Patient privacy / erasure | Privacy update, erasure request | `patient_privacy_preferences`, `patient_erasure_requests`, `patient_clinic_profiles`, `appointments`, `otp_challenges` | `04` Privacy and Erasure |
| `/wa` | WA-PAT | Notifications ledger | Patient-visible message thread | `notification_messages`, `whatsapp_ledger`, `notification_preferences` | `04` Patient WhatsApp Thread Mock |

## Operator PWA Surface

| Frontend route | Screen IDs | Backend flow | Endpoint groups | Primary tables | Required permissions |
| --- | --- | --- | --- | --- | --- |
| `/login` | OPR-01 | Operator auth | OTP request | `otp_challenges`, `whatsapp_ledger` | none |
| `/login/verify` | OPR-01 | Operator auth | OTP verify | `auth_sessions`, `users`, `clinic_memberships` | membership after verify |
| `/login/recover` | OPR-01 | Operator recovery | Recovery request | `recovery_challenges`, `audit_logs` | none |
| `/login/recover/new-phone` | OPR-01 | Operator recovery | Recovery verify, new phone OTP | `user_phones`, `otp_challenges`, `audit_logs` | none |
| `/register` | owner creation | Onboarding | Create account/clinic draft | `users`, `user_phones`, `tenants`, `clinic_memberships` | none |
| `/welcome` | onboarding entry | Onboarding | Onboarding read | `tenants`, `clinics`, `clinic_memberships` | owner |
| `/onboarding` | ONB-01..07 | Onboarding | Onboarding patch/complete | `clinics`, `branches`, `payment_methods`, `doctors`, `services`, `availability_rules`, `subscriptions`, `promo_redemptions` | owner |
| `/clinics` | OPR-02 | Clinic switcher | Operator clinics | `clinic_memberships`, `team_invites`, `notifications` | membership |
| `/[clinic]/today` | OPR-04 | Today | Today read | `appointments`, `appointment_holds`, `clinic_sessions`, `queue_entries`, `subscriptions`, `credit_accounts` | `appointment.view` or own |
| `/[clinic]/queue` | OPR-05, OPR-06, OPR-09, M-TOUCH | Queue/day ops | Sessions, queue, walk-ins, delay broadcast | `clinic_sessions`, `queue_entries`, `queue_events`, `appointments`, `walkin_verification_events`, `notification_messages` | `session.start_close`, `queue.call_next`, `queue.mark_seen`, `queue.manage`, `walkin.add`, `delay.broadcast` |
| `/[clinic]/schedule` | CAT-02, M-REQ | Schedule | Schedule read/update, closures | `availability_rules`, `availability_exceptions`, `closures`, `operator_requests`, `appointments` | `availability.manage_own_free`, `availability.request`, `availability.manage_any` |
| `/[clinic]/bookings` | OPR-07, OPR-08, M-TOUCH | Bookings | Booking list/detail/mutations, holds | `appointments`, `appointment_holds`, `appointment_state_events`, `notification_messages`, `audit_logs` | `appointment.view`, `appointment.create`, `appointment.cancel`, `appointment.reschedule`, `appointment.reassign`, `hold.create_release` |
| `/[clinic]/patients` | PTS-01 | Patients | Patient list | `patients`, `patient_clinic_profiles`, `patient_phones`, `appointments` | `patient.view`, `patient.view_phone` |
| `/[clinic]/patients/[id]` | PTS-02, PTS-05, M-ERASE-OP, M-PHONE, M-XDOC | Patients | Patient detail, edit, notes, instructions, phone, erasure | `patients`, `patient_notes`, `patient_instructions`, `patient_erasure_requests`, `otp_challenges` | `patient.view`, `patient.edit`, `patient.notes.add`, `patient.instructions.write`, `patient.change_phone`, `patient.erase` |
| `/[clinic]/waitlist` | PTS-03 | Waitlist | Waitlist CRUD | `waitlist_entries`, `waitlist_offers`, `patients` | `waitlist.manage`, Pro+ |
| `/[clinic]/requests` | TM-02, M-REQ, M-DECLINE | Requests | Request list/execute/decline | `operator_requests`, `request_events`, `notification_messages`, `audit_logs` | requester membership; execute permission by request |
| `/[clinic]/services` | CAT-01 | Services | Services CRUD, doctor mappings | `services`, `doctor_services`, `branch_services`, `appointments` | `service.view`, `service.manage`, `doctor_service.manage` |
| `/[clinic]/team` | TM-01, M-LEAVE-DR | Team | Team list/invite/remove | `clinic_memberships`, `team_invites`, `doctors`, `users`, `user_phones`, `appointments` | `team.view`, `team.manage` |
| `/[clinic]/reviews` | CAT-03 | Reviews | Reviews list/report | `reviews`, `review_reports` | owner/manager/doctor membership |
| `/[clinic]/reports` | MNY-02 | Reports | Report read/export | `report_snapshots`, `appointments`, `credit_ledger`, `reviews`, `export_jobs` | `reports.view`, `reports.export`, Pro+ |
| `/[clinic]/settings` | SET-01, SET-04 | Settings | Settings read/update | `clinic_settings`, `branches`, `payment_methods`, `announcement_strips`, `notifications` | `clinic.settings.manage`, `branch.manage` |
| `/[clinic]/settings/subscription` | MNY-01, M-HOT, M-FLOOR, M-GRACE, M-UPG, M-DOWN | Billing | Subscription reads/mutations, hot OTP, promo | `subscriptions`, `credit_accounts`, `credit_ledger`, `promo_redemptions`, `hot_action_challenges` | `billing.view`, `billing.manage`, `offers.view` |
| `/[clinic]/account` | SET-05 | Account | Account read/update, recovery | `users`, `user_phones`, `user_emails`, `clinic_memberships` | own account |
| `/[clinic]/audit` | SET-02, SET-03 | Audit/export | Audit read, data export | `audit_logs`, `export_jobs`, `hot_action_challenges` | `audit.view_full`, `audit.view_today`, `data.export_clinic` |
| `/offline` | PWA shell | Offline infrastructure | no mutation endpoints | browser cache only | none |

## Golden Path Coverage

| Golden path | Routes | Required backend flows |
| --- | --- | --- |
| Patient books in under a minute | `/c/[slug]` or `/dr/[slug]` -> `/c/[slug]/book` -> `/wa` | public discovery, booking session, availability, holds, OTP, appointment confirm, ledger |
| Owner first hour | `/get-started` -> operator auth -> `/onboarding` -> `/[clinic]/today` -> subscription | auth, onboarding, catalog seed, subscription shell |
| Clinic day | `/[clinic]/queue` -> `/a/[clinic]` -> `/m/[token]` | session, queue, arrival, manage queue read |
| Power flows upward | queue/schedule -> requests -> booking mutation | requests, patient-touch modal, notifications, audit |
| Data trust and exit | `/[clinic]/patients/[id]`, `/patient/privacy`, `/[clinic]/audit` | erasure, privacy, data export, audit |

## Deferred Trace Rows

Do not implement during built MVP backend unless the frontend surface is added and validated:

| Deferred area | Reserved source | Backend docs action later |
| --- | --- | --- |
| Founder admin | wireframe admin section | add admin trace matrix, RBAC, endpoints, acceptance criteria |
| Marketing send machinery | Wave 1 | add template, campaign, consent, Meta approval, send result tables |
| Annual billing and recharge packs | Wave 2 | add invoice/payment depth and recharge ledger endpoints |
| Recurring patients | Wave 3 | add cycle tables, 72/48/24 jobs, request paths |
| Lobby TV | Wave 3 | add pairing tokens, ticket-only SSE/polling, privacy tests |

