# Flow Endpoint Contracts

Status: implementation-ready route map, not final DTO source.
Base path: `/v1`.
Response errors use the shared envelope:

```json
{
  "error": {
    "code": "validation_error",
    "message": "Request validation failed",
    "request_id": "req_...",
    "details": []
  }
}
```

## Shared Conventions

- Auth: `public`, `manage-token`, `waitlist-token`, `patient-session`, or `operator-session`.
- Tenant source: public slug, explicit path clinic id, session membership, token lookup, or header after authentication.
- List endpoints use cursor pagination unless noted.
- Mutating endpoints that can be double-submitted accept `Idempotency-Key`.
- Use `409` for concurrency conflicts and state-machine conflicts.
- Use `422` for valid JSON that fails business validation.
- Use `429` for OTP/rate limits.

## Auth and Onboarding

| Endpoint | Auth | Permission | Contract |
| --- | --- | --- | --- |
| `POST /auth/otp/request` | public | none | Request fields: `phone`, `surface`, `purpose`. Response: `challenge_id`, `expires_at`, dev delivery hint. Errors: `429`, `422`. |
| `POST /auth/otp/verify` | public | none | Request: `challenge_id`, `code`, `surface`. Response: session, user summary, memberships. Errors: `401`, `429`. |
| `POST /auth/recovery/request` | public | none | Request: `phone` or `email`. Response is always generic. Side effect: recovery ledger/audit. |
| `POST /auth/recovery/verify` | public | none | Request: recovery token, new phone when applicable. Response: next OTP step or session. |
| `GET /operator/clinics` | operator-session | membership | Response: active clinic cards, pending invites, badges. |
| `POST /operator/clinics` | operator-session | none for new owner | Request: `display_name`, `slug`, optional `contact_phone`. Response: tenant, clinic, owner membership, onboarding state. Clinic specialties are not accepted here. |
| `GET /operator/clinics/{clinic_id}/onboarding` | operator-session | owner or manager | Response: computed onboarding counts, missing gates, and completion flag. Cross-tenant returns `404`. |
| `PATCH /operator/clinics/{clinic_id}/profile` | operator-session | owner or manager | Request: `display_name`, optional `contact_phone`. Response: clinic profile with doctor-derived `specialties[]`. Manual clinic specialty fields are rejected by contract. |
| `GET /operator/clinics/{clinic_id}/branches` | operator-session | owner or manager | Response: active branches for onboarding resume. |
| `POST /operator/clinics/{clinic_id}/branches` | operator-session | owner or manager | Request: `name`, `city`, `address_line`, optional `phone`, optional `is_primary`. Response: branch. |
| `GET /operator/clinics/{clinic_id}/doctors` | operator-session | owner or manager | Response: active doctors for onboarding resume. |
| `POST /operator/clinics/{clinic_id}/doctors` | operator-session | owner or manager | Request: `slug`, `display_name`, `primary_specialty_slug`, optional `specialty_slugs[]`, optional legacy `specialty`, optional `attach_owner`, optional `bio`. `attach_owner=true` is used only for solo owner-as-doctor onboarding. Response: doctor with `primary_specialty` and `specialties[]`. |
| `GET /operator/clinics/{clinic_id}/services` | operator-session | owner or manager | Response: active services. |
| `POST /operator/clinics/{clinic_id}/services` | operator-session | owner or manager | Request: `name`, `duration_minutes` in `10/15/20/30/60`, optional `price_egp`. Response: service. |
| `GET /operator/clinics/{clinic_id}/doctors/{doctor_id}/services` | operator-session | owner or manager | Response: doctor-service mappings for onboarding resume. |
| `PUT /operator/clinics/{clinic_id}/doctors/{doctor_id}/services` | operator-session | owner or manager | Request: full replacement `services[]` mapping. Response: mappings. |
| `GET /operator/clinics/{clinic_id}/doctors/{doctor_id}/availability-rules` | operator-session | owner or manager | Response: weekly availability rules for onboarding resume. |
| `PUT /operator/clinics/{clinic_id}/doctors/{doctor_id}/availability-rules` | operator-session | owner or manager | Request: full replacement `rules[]`. Response: rules. |
| `POST /operator/onboarding:complete` | operator-session | owner | Deferred until publish/go-live gating; current MVP status is computed by `GET /operator/clinics/{clinic_id}/onboarding`. |

## Public Discovery

| Endpoint | Auth | Permission | Contract |
| --- | --- | --- | --- |
| `GET /public/clinics/{slug}` | public | none | Response: `clinic` with `id`, `slug`, `display_name`, `contact_phone_e164`, display-only `payment_methods`, doctor/service-derived `specialties[]`, active `branches[]`, active `doctors[]`, per-doctor `services[]`, per-doctor weekly `availability_rules[]`, and clinic `reviews`. Draft/unlisted/suspended/archived clinics return `404`. |
| `GET /public/clinics/{slug}/availability-summary` | public | none | Query: optional `specialty`, optional `from` date, optional `days` 1-31. Response: `clinic_slug`, date window, and doctor rows with `today`, `next_available`, or `not_available`. Current Flow 2 summary is based on weekly availability rules only; real slot conflicts and holds arrive in Flow 3. |
| `GET /public/doctors/{slug}` | public | none | Response: shared public doctor profile with primary/additional specialties, reviews, and `clinics[]`; each clinic row includes branch info and services. Doctor slug lookup uses the public doctor index and then reads each clinic through tenant-scoped RLS. |
| `POST /public/clinic-reports` | public | none | Request: `clinic_slug`, `reason` (`appears_closed`, `wrong_info`, `unsafe_or_unlicensed`, `other`), optional `details`, optional `contact`. Response: `report.id`, `status`, `created_at`. Rate limiting is still pending the shared rate-limit layer. |

## Booking Funnel

| Endpoint | Auth | Permission | Contract |
| --- | --- | --- | --- |
| `POST /public/booking-sessions` | public or patient-session | none | Request: `clinic_slug`, `doctor_id`, optional `branch_id`, source. Response: `session_id`, pinned clinic/doctor, next step, expires_at. |
| `GET /public/booking-sessions/{session_id}` | public token | none | Response: pinned context, selected service/slot/patient draft, hold status. |
| `GET /public/booking-sessions/{session_id}/slots` | public token | none | Query: `day`, optional service. Response: free/taken/held slot grid and waitlist eligibility. |
| `POST /public/booking-sessions/{session_id}/holds` | public token | none | Request: `service_id`, `branch_id`, `starts_at`. Response: `hold_id`, expiry. Errors: `409` slot taken/held. |
| `DELETE /public/booking-sessions/{session_id}/holds/{hold_id}` | public token | none | Releases active hold. Response: `204`. |
| `PATCH /public/booking-sessions/{session_id}/patient` | public token | none | Request: account-holder details, optional dependent details, note, consent, offers opt-in. Response: updated draft and OTP requirement. |
| `POST /public/booking-sessions/{session_id}/otp/request` | public token | none | Sends booking OTP unless logged-in session already verifies the phone. Response: challenge id. |
| `POST /public/booking-sessions/{session_id}/otp/verify` | public token | none | Verifies challenge. Response: session state `AwaitingConfirm`. |
| `POST /public/booking-sessions/{session_id}:confirm` | public token | none | Creates appointment. Response: booking summary, ticket, manage token, share/copy options. Errors: `409` conflict, `422` overlap/anti-hoarding. |
| `POST /public/waitlist` | public or patient-session | none plus tier gate | Request: clinic, doctor, service, date, phone/patient details. Response: waitlist entry and manage token. |

## Manage Link and Patient Profile

| Endpoint | Auth | Permission | Contract |
| --- | --- | --- | --- |
| `GET /manage/{token}` | manage-token | none | Response: booking state, queue state, cancel/reschedule eligibility, instructions, review status. |
| `POST /manage/{token}:cancel` | manage-token | none | Cancels if outside cutoff. Response: cancelled state. Side effect: frees slot and triggers waitlist. |
| `GET /manage/{token}/reschedule-options` | manage-token | none | Query: date range. Response: same doctor/service slot grid. |
| `POST /manage/{token}:reschedule` | manage-token | none | Request: new slot. Response: updated booking and message ledger status. |
| `POST /manage/{token}/reviews` | manage-token | none | Request: doctor rating, clinic rating, text. Response: published review. |
| `PATCH /manage/{token}/reviews/{review_id}` | manage-token | none | Request: updated ratings/text. Response: updated review. |
| `GET /arrival/{clinic_slug}` | manage-token or patient-session | none | Response: arrival instructions and possible booking matches. |
| `POST /arrival/{clinic_slug}:check-in` | arrival token or operator session | queue.manage for operator path | Request: appointment token or selected booking. Response: checked-in queue state. |
| `GET /waitlist-offers/{token}` | waitlist-token | none | Response: offer, countdown, slot details. |
| `POST /waitlist-offers/{token}:claim` | waitlist-token | none | Confirms slot if not expired. Response: appointment summary. |
| `POST /patient/auth/otp/request` | public | none | Request: phone. Response: challenge. |
| `POST /patient/auth/otp/verify` | public | none | Response: patient session and profile route. |
| `GET /patient/profile` | patient-session | none | Response: cross-clinic upcoming/past visits, dependents, reviews, waitlists, privacy switches. |
| `PATCH /patient/profile` | patient-session | none | Request: name, DOB, gender, dependents. Response: updated profile. |
| `PATCH /patient/privacy` | patient-session | none | Request: per-clinic reminder/offer/follow-up switches. Response: saved switches. |
| `POST /patient/erasure-requests` | patient-session plus OTP when required | none | Request: scope this-clinic/everywhere. Response: blocked reason or completed anonymization job. |

## Operator Today and Queue

| Endpoint | Auth | Permission | Contract |
| --- | --- | --- | --- |
| `GET /operator/clinics/{clinic_id}/today` | operator-session | `appointment.view` or own | Response: stats, expected arrivals, holds, active sessions, banners. |
| `GET /operator/clinics/{clinic_id}/sessions/current` | operator-session | `appointment.view` or own | Response: current sessions by doctor. |
| `POST /operator/clinics/{clinic_id}/sessions` | operator-session | `session.start_close` | Request: doctor, branch, date. Response: session. |
| `POST /operator/sessions/{session_id}:close` | operator-session | `session.start_close` | Closes normal session. Response: summary. |
| `POST /operator/sessions/{session_id}:force-close` | operator-session | `session.force_close` | Request: patient-touch decision. Response: summary and ledger rows. |
| `GET /operator/sessions/{session_id}/queue` | operator-session | `appointment.view` or own | Response: queue rows, now serving, permissions. |
| `GET /operator/sessions/{session_id}/queue/events` | operator-session via query token for SSE | `appointment.view` or own | SSE events, with 60-second polling fallback. |
| `POST /operator/sessions/{session_id}/queue:call-next` | operator-session | `queue.call_next` | Moves next FIFO entry to in-consultation. Response: queue state. |
| `POST /operator/queue-entries/{entry_id}:mark-seen` | operator-session | `queue.mark_seen` | Response: appointment seen, instructions prompt state. |
| `POST /operator/queue-entries/{entry_id}:mark-no-show` | operator-session | `appointment.mark_no_show` | Response: no-show state. |
| `POST /operator/sessions/{session_id}/walk-ins` | operator-session | `walkin.add` | Request: patient, doctor, service, placement, skip OTP. Response: queue entry. |
| `POST /operator/sessions/{session_id}:delay-broadcast` | operator-session | `delay.broadcast` | Request: delay minutes/message preset, patient-touch cost. Response: ledger rows. |

## Operator Bookings and Schedule

| Endpoint | Auth | Permission | Contract |
| --- | --- | --- | --- |
| `GET /operator/clinics/{clinic_id}/bookings` | operator-session | `appointment.view` | Query: date range, doctor, service, search. Response: paginated booking list. |
| `POST /operator/clinics/{clinic_id}/bookings` | operator-session | `appointment.create` | Request: patient, doctor, service, slot, source phone/manual. Response: booking. |
| `GET /operator/bookings/{booking_id}` | operator-session | `appointment.view` | Response: booking detail, patient phone if allowed, available actions. |
| `POST /operator/bookings/{booking_id}:check-in` | operator-session | `queue.manage` | Response: checked-in queue entry. |
| `POST /operator/bookings/{booking_id}:cancel` | operator-session | `appointment.cancel` | Request: patient-touch decision. Response: cancelled booking. |
| `POST /operator/bookings/{booking_id}:reschedule` | operator-session | `appointment.reschedule` | Request: slot, patient-touch decision. Response: moved booking. |
| `POST /operator/bookings/{booking_id}:reassign` | operator-session | `appointment.reassign` | Request: new doctor, patient-touch decision. Response: reassigned booking. |
| `POST /operator/clinics/{clinic_id}/holds` | operator-session | `hold.create_release` | Request: doctor, branch, service, slot. Response: 15-minute hold. |
| `DELETE /operator/holds/{hold_id}` | operator-session | `hold.create_release` | Response: `204`. |
| `GET /operator/clinics/{clinic_id}/schedule` | operator-session | `appointment.view` or own | Response: rules, exceptions, closures, affected-booking counts. |
| `PATCH /operator/availability-rules/{rule_id}` | operator-session | `availability.manage_own_free` or `availability.manage_any` | Request: hours/breaks. Response: updated rule or request id. |
| `POST /operator/closures` | operator-session | `availability.manage_any` or request path | Request: date, scope, reason, patient-touch decision if booked. Response: closure or request. |

## Patients and Waitlist

| Endpoint | Auth | Permission | Contract |
| --- | --- | --- | --- |
| `GET /operator/clinics/{clinic_id}/patients` | operator-session | `patient.view` | Query: search, reminders, erased. Response: paginated patients with phone if permitted. |
| `GET /operator/patients/{patient_id}` | operator-session | `patient.view` | Response: profile, visits, notes, instructions, privacy, available actions. |
| `PATCH /operator/patients/{patient_id}` | operator-session | `patient.edit` | Request: name, DOB, gender. Response: updated patient. |
| `POST /operator/patients/{patient_id}/notes` | operator-session | `patient.notes.add` | Request: body. Response: note. |
| `POST /operator/patients/{patient_id}/instructions` | operator-session | `patient.instructions.write` | Request: appointment optional, body. Response: instruction. |
| `POST /operator/patients/{patient_id}/phone-change/otp` | operator-session | `patient.change_phone` | Request: new phone. Response: challenge. |
| `POST /operator/patients/{patient_id}:change-phone` | operator-session | `patient.change_phone` | Request: challenge id/code. Response: updated phone. |
| `POST /operator/patients/{patient_id}/erasure-requests` | operator-session | `patient.erase` | Request: scope and patient confirmation phone flow. Response: blocked or pending/completed request. |
| `GET /operator/clinics/{clinic_id}/waitlist` | operator-session | `waitlist.manage` | Query: date, doctor. Response: FIFO entries. |
| `POST /operator/clinics/{clinic_id}/waitlist` | operator-session | `waitlist.manage` | Request: patient, doctor, service, date. Response: entry. |
| `DELETE /operator/waitlist/{entry_id}` | operator-session | `waitlist.manage` | Response: `204`. |

## Services, Team, Requests, Reviews, Settings

| Endpoint | Auth | Permission | Contract |
| --- | --- | --- | --- |
| `GET /operator/clinics/{clinic_id}/services` | operator-session | `service.view` | Response: services, doctors, mappings, branch toggles. |
| `POST /operator/clinics/{clinic_id}/services` | operator-session | `service.manage` | Request: name, duration, price, doctors. Response: service. |
| `PATCH /operator/services/{service_id}` | operator-session | `service.manage` | Request: editable fields/status. Response: service. |
| `DELETE /operator/services/{service_id}` | operator-session | `service.manage` | Deletes only with zero future bookings. Response: `204` or `409`. |
| `PUT /operator/doctors/{doctor_id}/services` | operator-session | `doctor_service.manage` | Request: mappings and price overrides. Response: mappings. |
| `GET /operator/clinics/{clinic_id}/team` | operator-session | `team.view` | Response: members and invites. |
| `POST /operator/clinics/{clinic_id}/team-invites` | operator-session | `team.manage` | Request: name, phone, role, optional doctor profile. Response: invite/member. |
| `DELETE /operator/memberships/{membership_id}` | operator-session | `team.manage` | Response: removed or `409` if future bookings require resolution. |
| `GET /operator/clinics/{clinic_id}/requests` | operator-session | membership | Response: request cards relevant to actor. |
| `POST /operator/requests/{request_id}:execute` | operator-session | permission implied by request | Request: patient-touch decision if needed. Response: executed request. |
| `POST /operator/requests/{request_id}:decline` | operator-session | owner/manager | Request: mandatory note. Response: declined request. |
| `GET /operator/clinics/{clinic_id}/reviews` | operator-session | owner/manager/doctor membership | Response: review list and report state. |
| `POST /operator/reviews/{review_id}/reports` | operator-session | membership | Request: reason. Response: report id. |
| `GET /operator/clinics/{clinic_id}/settings` | operator-session | membership | Response: profile, branches, payment methods, policies, announcement. |
| `PATCH /operator/clinics/{clinic_id}/settings` | operator-session | `clinic.settings.manage` | Request: settings patch. Response: settings. |
| `GET /operator/account` | operator-session | none | Response: own phone, recovery email, memberships. |
| `PATCH /operator/account` | operator-session | none | Request: recovery email or account preferences. Response: account. |

## Billing, Reports, Audit

| Endpoint | Auth | Permission | Contract |
| --- | --- | --- | --- |
| `GET /operator/clinics/{clinic_id}/subscription` | operator-session | `billing.view` | Response: package, credits, weights, grace/floor state, offers. |
| `POST /operator/clinics/{clinic_id}/subscription:upgrade` | operator-session | `billing.manage` | Request: package. Response: new subscription state. |
| `POST /operator/clinics/{clinic_id}/subscription:downgrade` | operator-session | `billing.manage` | Request: package and acknowledged consequences. Response: scheduled/current state. |
| `POST /operator/clinics/{clinic_id}/subscription:cancel` | operator-session plus hot OTP | `billing.manage` | Response: cancelled state. |
| `POST /operator/clinics/{clinic_id}/subscription:auto-pay` | operator-session plus hot OTP | `billing.manage` | Request: enabled. Response: state. |
| `POST /operator/clinics/{clinic_id}/promo-redemptions` | operator-session | `billing.manage` | Request: code. Response: redemption and subscription/credit effect. |
| `POST /operator/hot-actions/otp/request` | operator-session | owner-only by action | Request: action. Response: challenge. |
| `POST /operator/hot-actions/otp/verify` | operator-session | owner-only by action | Request: challenge/code. Response: verified action token. |
| `GET /operator/clinics/{clinic_id}/reports/{report_key}` | operator-session | `reports.view` | Query: date range, doctor. Response: report data. |
| `POST /operator/clinics/{clinic_id}/reports/{report_key}/exports` | operator-session | `reports.export` | Response: export job. |
| `GET /operator/clinics/{clinic_id}/audit` | operator-session | `audit.view_full` or `audit.view_today` | Query: date, actor, action. Response: scoped audit entries. |
| `POST /operator/clinics/{clinic_id}/exports` | operator-session plus hot OTP | `data.export_clinic` | Response: data export job. |

