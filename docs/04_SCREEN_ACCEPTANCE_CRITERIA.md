# Screen Acceptance Criteria

Status: backend acceptance criteria for built MVP routes.
Scope: `frontend_3yadti` and `frontend_3yadti_operator`.

## Shared Acceptance Criteria

- Every screen has loading, empty, success, and API error states.
- Every API error displays a safe message and retains `request_id` for support.
- Permission-denied actions are hidden or disabled according to UI contract; executing a denied endpoint returns `403`.
- Cross-tenant resources return `404`.
- Suspended clinic mutations return `403` while reads still work.
- All forms normalize Arabic-Indic digits for phone, OTP, and slug-like inputs.
- All patient-touch mutations either classify as A, B, C, or D and follow the category behavior.
- Package-gated features return a clear blocked state without pretending the feature is absent when the UI needs to explain the gate.

## Consumer and Patient Routes

### `/` - Owner Landing

Given the landing page loads, when package and feature data are requested, then the page can render current public package summaries without exposing internal billing IDs.

Acceptance:
- Public content loads without auth.
- Package claims match backend package feature seeds.
- Calls to action route to operator signup without creating patient/operator session leakage.

### `/get-started` - Operator Entry Redirect

Given a clinic owner starts signup, when the entry page resolves target URL, then it links to the operator app using configured app URLs.

Acceptance:
- No backend session is created from the patient origin.
- Existing query context is preserved only if safe.

### `/c/[slug]` - Clinic Public Page

Given an active clinic slug, when the page loads, then it shows clinic profile, doctors, services, availability badges, payment-method display notes, and reviews.

Acceptance:
- Public response includes only active public doctors/services.
- Specialty filtering is derived from active doctors, their active specialties, and active service mappings.
- Manual clinic profile specialties never appear unless at least one active service-backed doctor has that specialty.
- Draft, suspended, archived, or unlisted clinics return `404`.
- Report clinic creates a report without login.
- Empty doctors/services/reviews states render from explicit empty API arrays.
- SEO metadata, `MedicalClinic` JSON-LD, `robots.txt`, `sitemap.xml`, and `llms.txt` exist for the implemented public surface.

### `/dr/[slug]` - Doctor Public Page

Given an active doctor slug, when the page loads, then it shows doctor bio, license text as typed, clinic rows, services per clinic, and reviews.

Acceptance:
- Doctor profile aggregates public reviews across clinics.
- Clinic branches are shown as information, not alternate booking entry choices.
- Booking entry pins doctor plus selected clinic.
- A doctor with no active clinics shows a clear unavailable state.
- Doctor page emits physician JSON-LD and data-driven page metadata.

### `/c/[slug]/book` - Booking Funnel

Given a patient starts from a clinic or doctor page, when the booking session is created, then clinic and doctor are pinned for the entire funnel.

Acceptance:
- Branch step appears only for multi-branch eligible clinics.
- Service list contains only services offered by the pinned doctor.
- Slot grid hides unbookable slots and marks held/taken slots.
- Selecting a slot creates a 10-minute pencil hold.
- Patient info labels account-holder fields separately from dependent fields.
- Dependent booking adds dependent details inline and requires no second OTP.
- Logged-in patient skips OTP; guest patient verifies OTP.
- Confirm creates appointment, price snapshot, ticket, manage token, and ledger entry.
- Overlap and anti-hoarding blocks return actionable errors.
- Full day exposes waitlist door only when tier allows it.

### `/m/[token]` - Manage Link

Given a valid manage token, when the page loads, then it shows the correct pre-visit, live queue, cancelled, or after-visit state.

Acceptance:
- Token older than 30 days after appointment returns expired state.
- Cancel and reschedule buttons are available only outside the 120-minute cutoff.
- Live queue state appears only after session start and check-in.
- Cancel frees slot and triggers waitlist FIFO.
- Cancelled booking shows who changed it when safe to show.

### `/m/[token]/reschedule` - Patient Reschedule

Given reschedule is allowed, when patient selects a new slot, then the booking moves with same doctor and service.

Acceptance:
- Slot grid excludes unavailable and conflicting slots.
- Old slot is released only after new slot is secured.
- Successful reschedule writes one notification ledger row when automation applies.
- Cutoff-passed state explains to call the clinic.

### `/m/[token]/review` and `/m/[token]/review/edit` - Review

Given a seen appointment and valid manage token, when patient submits review, then one published review is created for that booking.

Acceptance:
- Review requires doctor rating, clinic rating, and valid text rules.
- Second review for same booking is blocked.
- Edit route works only inside allowed edit window.
- Clinic users cannot delete reviews; they can report abuse from operator review screen.

### `/a/[clinic]` - Arrival QR

Given patient scans clinic QR, when the backend matches a current booking, then patient is checked in and queue position is shown.

Acceptance:
- Manage link alone cannot self-check-in.
- Reception fallback can check in from operator route.
- Payment methods are display-only.
- If no booking matches the phone/session, the screen directs patient to reception.

### `/w/[token]` - Waitlist Claim

Given a waitlist offer token, when the patient opens within 30 minutes, then the slot can be claimed.

Acceptance:
- Countdown is driven by backend expiry.
- Claim creates confirmed appointment and consumes offer.
- Expired/unclaimed offer rolls to next FIFO patient through system job.
- Reusing a consumed token returns a safe terminal state.

### `/patient` - Profile Home and Login

Given unauthenticated patient, when they enter phone and OTP, then a patient session opens.

Acceptance:
- Booking never requires profile login.
- Profile shows cross-clinic history without leaking one clinic's data to another clinic.
- Upcoming, past, dependents, reviews, waitlists, and instructions come from backend.
- Empty profile state renders for a new patient.

### `/patient/me` - Profile Basics

Given a logged-in patient, when they update basics or dependents, then data saves to the account/person model.

Acceptance:
- Name, DOB, and gender validate.
- Dependents have name, DOB, gender, relationship.
- Phone change requires OTP to the new phone.
- New phone already taken is blocked with support path.

### `/patient/privacy` - Privacy and Erasure

Given a logged-in patient, when they change reminders/offers switches, then preferences save per clinic.

Acceptance:
- Switches are per clinic, not global unless requested.
- Erase this clinic requires OTP and blocks on future booking in that clinic.
- Erase everywhere requires stronger confirmation and blocks on future booking anywhere.
- Completed erasure anonymizes in place and preserves truthful historical statistics.

### `/wa` - Patient WhatsApp Thread Mock

Given notification ledger rows exist, when this screen is backed by API, then it renders patient-visible message history.

Acceptance:
- OTP, confirmation, reminder, turn, delay, cancel/rebook, waitlist, review, and follow-up messages appear from ledger data.
- STOP state returns one switch-link message and does not guess intent.
- Messages from team/operator thread never appear here.

## Operator Routes

### `/login`, `/login/verify`, `/login/recover`, `/login/recover/new-phone`

Given operator enters phone, when OTP is verified, then operator session is created for app origin only.

Acceptance:
- Dev OTP is `123456`.
- OTP attempts and lockout rules are enforced.
- Recovery request response is generic.
- Recovery creates audit/platform alert.
- Session does not authenticate patient origin.

### `/register`, `/welcome`, `/onboarding`

Given new owner registers, when onboarding completes, then a tenant is ready for real booking.

Acceptance:
- Onboarding cannot complete without doctor, service, and hours.
- Clinic profile does not manually select specialties; each created doctor has a clear primary specialty.
- Owner-as-doctor onboarding creates/links the owner as the first practitioner and uses that doctor's primary specialty.
- Medical center specialties appear from active doctors and disappear when the last active doctor/service for that specialty is removed.
- Doctor invite creates loginable account.
- Service price is required.
- Payment methods are saved as display-only.
- Founding/promo code redemption is persisted when supplied.

### `/clinics`

Given operator has memberships, when clinic switcher loads, then active clinics and pending invites display.

Acceptance:
- One account can have many memberships.
- Pending invite confirmation attaches to existing account.
- Bell badges are tenant-scoped.

### `/[clinic]/today`

Given authenticated member opens day view, when API loads, then role-scoped day data appears.

Acceptance:
- Owner/manager/reception see clinic day; doctor sees own relevant data.
- Grace, floor, and quota banners reflect subscription state.
- Loading/empty/error states do not lose selected clinic context.

### `/[clinic]/queue`

Given clinic day is not started, when authorized actor presses Start Clinic, then a session opens manually.

Acceptance:
- No auto-start exists.
- Reception cannot start session.
- Call next follows FIFO and enforces one in-consultation per doctor.
- Doctor can call/seen only own queue.
- Walk-in can be added by owner/manager/reception.
- Skip OTP is audit-logged and sends no messages until verified.
- Delay broadcast requires cost preview and permission.
- Force close is owner/manager only.

### `/[clinic]/bookings`

Given operator opens bookings, when filters/search are used, then matching bookings load across the allowed horizon.

Acceptance:
- Phone column appears only with `patient.view_phone`.
- Booking detail drawer actions match permissions.
- Doctors see own bookings read-only for cancel/reschedule/reassign.
- Staff single cancel/reschedule bypasses patient cutoff but uses patient-touch modal.
- Reassign keeps patient informed through category B flow.
- Hold action parks free slots only, never existing bookings.

### `/[clinic]/schedule`

Given schedule page loads, when actor changes availability, then backend applies free-date changes or creates request for booked dates.

Acceptance:
- Doctor own free-time edit is instant.
- Doctor booked-date change becomes request.
- Owner/manager booked-date change requires patient-touch flow.
- Closures hide public slots and count affected bookings.

### `/[clinic]/patients` and `/[clinic]/patients/[id]`

Given member opens patients, when data loads, then list/detail respect scope and phone permissions.

Acceptance:
- Doctor sees own patients only.
- Internal notes never show to patient surfaces.
- Patient-facing instructions show on patient profile/manage views.
- Patient edit is silent category A.
- Phone change requires OTP to new phone.
- Operator-assisted erasure requires patient OTP and blocks on future booking.

### `/[clinic]/waitlist`

Given Pro+ clinic and authorized actor, when waitlist opens, then FIFO entries are visible and manageable.

Acceptance:
- Below-tier clinics see package-gated state.
- One active entry per person/doctor/day.
- Removing an entry audits actor and reason.
- Manual refill trigger does not exist; refill is system-owned.

### `/[clinic]/requests`

Given requests exist, when owner/manager executes or declines, then requester and executor are both recorded.

Acceptance:
- Execute checks current permission and current affected patients.
- Stale request re-validates at execution time.
- Decline requires note.
- Requester receives outcome notification.

### `/[clinic]/services`

Given services screen loads, when services are changed, then catalog and doctor mappings persist.

Acceptance:
- At least one active service remains.
- Price and duration validate.
- Hide is allowed with history preserved.
- Delete is blocked by future bookings.
- Per-doctor prices create appointment price snapshots at booking time.
- Premium branch toggles are package-gated.

### `/[clinic]/team`

Given owner opens team, when inviting a practitioner, then a loginable account is created or linked.

Acceptance:
- Manager can view but not manage team.
- Reception and doctor cannot view team tab.
- Removing member is blocked until future bookings are resolved where needed.
- No-escalation guard prevents granting stronger permissions.

### `/[clinic]/reviews`

Given reviews exist, when clinic user opens reviews, then reviews are visible by allowed scope.

Acceptance:
- Owner/manager see clinic reviews.
- Doctor sees own reviews.
- No delete action exists.
- Report abuse creates review report.

### `/[clinic]/reports`

Given Pro+ clinic and authorized actor, when report filters are applied, then backend returns report data.

Acceptance:
- Below-tier clinics see package-gated state.
- Reports include bookings, no-shows, patients, estimated income, credits, reviews trend, day operations.
- Estimated income uses seen-visit price snapshots and is labeled as estimate.
- CSV export requires `reports.export`.

### `/[clinic]/settings`

Given owner/manager opens settings, when settings change, then clinic policy updates.

Acceptance:
- Reception/doctor cannot manage settings.
- Branch management is Premium-gated.
- Payment methods remain display-only.
- Lead/cutoff changes affect future slot calculations.
- Announcement strip appears on public clinic page.

### `/[clinic]/settings/subscription`

Given owner/manager opens subscription, when data loads, then package, credits, weights, offers, grace, and floor states appear.

Acceptance:
- Manager can view but owner-only actions are disabled/denied.
- Auto-pay toggle, cancel subscription, and other hot actions require fresh OTP.
- Credit floor blocks paid sends only.
- Tier never drops because credits run out.
- Upgrade is immediate; downgrade requires consequence acknowledgement.

### `/[clinic]/account`

Given operator opens account, when they update recovery data, then own account is changed without affecting memberships.

Acceptance:
- Phone change requires OTP.
- Recovery email verification is audited.
- Leaving clinic respects role and booking constraints.

### `/[clinic]/audit`

Given actor opens audit, when entries load, then scope follows permission.

Acceptance:
- Owner sees full 24-month audit.
- Manager/reception see today.
- Doctor sees own-today.
- Data export is owner-only, OTP-gated, audited, and creates export job.

### `/offline`

Given PWA has cached shell, when network is absent, then offline shell loads without allowing mutations.

Acceptance:
- Offline screen does not claim data is fresh.
- Mutations require online API.
- Returning online resumes current clinic route safely.

## Deferred Screen Notes

These built docs intentionally do not provide full acceptance criteria for:

- Founder admin.
- Marketing send machinery.
- Recurring patients.
- Lobby TV.
- Annual billing.
- Recharge packs.

When those surfaces are built, add matching endpoint and acceptance sections before backend implementation.

