# Backend Checkpoint

Last updated: 2026-06-20 (Flow 5 §13 late-pace badge + ahead-note deferral + real-mode defaults — see §14)

## 1. Current Goal

Flow 1 operator authentication and clinic onboarding is implemented, deployed, and integrated with the operator frontend. Flow 2 Public Discovery Pages is implemented, deployed, and integrated with the consumer frontend. Before starting Flow 3, we corrected the core specialty business rule so clinic specialties are derived from active doctors/services instead of manual clinic profile selections.

After manual testing, we also fixed a registration UX issue in the operator frontend: verified phone/recovery email can now be edited before account creation, and Arabic auth screens no longer show raw English backend error messages. The operator frontend fix has been pushed, but Codex did not deploy it; Ahmed will deploy the frontend manually.

This checkpoint is the handover state for continuing backend implementation without re-discovering the context.

## 2. Business Model We Agreed On

- One user can belong to many clinics through memberships.
- One clinic can have many members.
- One clinic can have many branches.
- One clinic can have many doctors.
- One clinic can expose many public specialties, but the clinic specialty list is not manually maintained.
- One doctor can own one or more clinics.
- One doctor can also be invited to work in other clinics.
- A doctor can have different roles in different clinics.
- A doctor can work in one or more branches inside a clinic.
- Availability must be branch-aware.
- Public specialties must be derived from active doctors/practitioners, their active specialties, and active service mappings.
- A solo doctor private clinic should create/link the owner as the clinic doctor/practitioner.
- For a solo doctor private clinic, the selected primary specialty belongs to the owner doctor; public clinic specialties come from that doctor.
- For medical centers, every doctor has a primary specialty, and clinic public filters update automatically as doctors are added, removed, or deactivated.
- Manual clinic specialty selections must not be treated as source of truth.
- The clinic switcher must show every clinic the logged-in user can access, whether the user owns it or was invited to work there.

## 3. What Was Already Completed

- Backend Flow 1 is completed for owner/operator auth, registration, clinic shell creation, onboarding persistence, hard gates, branches, doctors, services, doctor-service mapping, availability rules, subscription shell, and onboarding completion.
- Operator frontend Flow 1 is integrated with the real backend.
- Railway deployment is working at `https://api-production-e127.up.railway.app`.
- `/ready` returns ready with database, migrations, and tenant context checks ready.
- Manual browser testing passed for login/register/onboarding/go-live.
- Onboarding works with real backend data.
- Payment and promo behavior are intentionally deferred to Flow 9. Current payment methods are display-only clinic payment methods for patients at arrival; subscription card and promo are not real billing systems yet.
- Today, queue, booking, patient, reporting, billing, and other operator screens still use mock data until their later backend flows.

Latest pushed commits at this checkpoint:

- Backend repo: `dda2459` - `feat(billing): enforce plan entitlements and seat caps` (deployed to Railway as deployment `e6b0bad0`)
- Operator frontend repo: `9fbf7e4` - `feat(billing): read clinic tier from backend session entitlements`
- Consumer frontend repo: `9a15422` - `feat: integrate public discovery pages`
- Umbrella repo pointer update: `04ad5df` - `chore: bump submodule pointers to plan-entitlements enforcement`

## 4. What Is Being Changed Now

The active correction replaces manual clinic specialty selection with doctor-derived specialty projection.

Implemented changes:

- Added/supports `specialties`.
- Keeps legacy `clinic_specialties` as a non-source table, but clears existing rows and removes runtime write grants.
- Added/supports `doctor_specialties`.
- Added doctor primary specialty via `doctors.primary_specialty_id`.
- Updated clinic creation/profile APIs so they no longer accept manual `specialty_slugs[]`.
- Updated clinic onboarding so Step 1 collects clinic shell/contact only.
- Updated owner-as-doctor creation to link the current owner user to the created doctor row.
- Updated doctor creation/onboarding so each doctor carries the specialty source of truth through `primary_specialty_slug` and optional `specialty_slugs[]`.
- Updated public discovery so clinic specialty filters include only active doctors with active service mappings.
- Kept branch-aware availability intact through `availability_rules.branch_id`.
- Kept old single `specialty` response fields as compatibility shims while adding the correct `specialties[]` and `primary_specialty` fields.

## 5. Files / Areas Modified

Backend database and migrations:

- `migrations/0006_multi_specialty_model.sql`
- `migrations/0008_doctor_derived_specialties.sql`
- `migrations/meta/_journal.json`

Backend models/entities:

- `src/db/schema.ts`
- `src/specialties/service.ts`

Backend API/service contracts:

- `src/auth/service.ts`
- `src/operator/onboarding.ts`
- `src/routes/v1/operator.ts`
- `src/routes/v1/operator-onboarding.ts`

Backend tests:

- `tests/auth-flow.test.ts`
- `tests/operator-onboarding.test.ts`
- `tests/public-discovery.test.ts`

Backend docs:

- `docs/00_IMPLEMENTATION_PLAN.md`
- `docs/03_FLOW_ENDPOINTS.md`
- `docs/04_SCREEN_ACCEPTANCE_CRITERIA.md`

Operator frontend onboarding:

- `app/(auth)/onboarding/page.tsx`
- `lib/api/client.ts`

Operator frontend auth UX fixes:

- `app/(auth)/register/page.tsx`
- `app/(auth)/login/page.tsx`
- `app/(auth)/login/verify/page.tsx`
- `lib/api/errors.ts`

Operator frontend testing/support fixes included in the same frontend checkpoint:

- `components/auth/logout-button.tsx`
- `components/shell/topbar.tsx`
- `app/(auth)/layout.tsx`
- `app/layout.tsx`

## 6. Known Gaps / Deferred Work

- Real billing is not part of this slice.
- Promo validation/redemption is not part of this slice.
- Patient payment collection is not part of the MVP.
- Deep booking, today, queue, patient, reports, audit, and billing data flows are not part of Flow 1.
- Full invite/practitioner acceptance/login workflow remains incomplete unless addressed in a later team/settings slice.
- Real doctor invite acceptance/profile completion remains a later team/settings slice; current onboarding can create doctors and owner-as-doctor records directly.
- Flow 2 Public Discovery Pages are implemented locally for clinic page, doctor page, availability summary, and clinic report intake.
- Generated OpenAPI client is still not in use by the frontend. The current integration uses a small handwritten client and must eventually be replaced by generated client output to reduce drift.
- Operator frontend auth UX fix is pushed but not deployed by Codex. Ahmed will deploy it manually.

## 7. Validation Done

Backend:

- `npm run typecheck` passed locally.
- `npm run build` passed locally.
- `railway run --service api npm run db:migrate` applied migrations through `0008_doctor_derived_specialties.sql`.
- `railway run --service api npx vitest run tests/auth-flow.test.ts` passed after adding duplicate recovery-email regression coverage.
- `railway run --service api npx vitest run tests/operator-onboarding.test.ts tests/public-discovery.test.ts` passed: 2 test files, 8 tests.
- `railway run --service api npm test` passed: 7 test files, 22 tests.
- Railway deployment `845f56a7-ccf3-48aa-8d8e-dc307824a6d4` succeeded for the duplicate recovery-email fix.
- Live `/ready` returned `status: ready`.
- Live `/openapi.json` includes public discovery endpoints and doctor specialty fields.

Frontend:

- Operator frontend `npm run lint` passed after the register/auth UX fix.
- Operator frontend `npm run build` passed after the register/auth UX fix.
- Local app responded at `http://localhost:3000`.
- Browser smoke test confirmed onboarding and public pages render with no console errors.
- Manual browser test confirmed the register page can edit verified phone and recovery email before account creation.
- Manual browser test confirmed Arabic auth/register error messages no longer leak raw English API messages.
- Consumer frontend `npm run lint` and `npm run build` passed for Flow 2 public discovery integration.

Live multi-specialty scenario tested:

- Registered a fresh operator via dev OTP.
- Created a clinic shell without manual clinic specialties.
- Created an owner doctor with primary specialty `dentistry`.
- Created branch, service, doctor-service mapping, and branch-aware availability.
- Completed onboarding successfully.
- Verified public clinic specialties derive from the active doctor/service mapping.
- Verified adding a service-backed active doctor with `dermatology` adds `dermatology` to public filters.
- Verified deactivating that doctor removes `dermatology` from public filters.

## 8. Current Flow 2 State

Implemented in this slice:

- `GET /v1/public/clinics/{slug}` returns public clinic data from real tenant/onboarding storage.
- `GET /v1/public/clinics/{slug}/availability-summary` returns branch-aware weekly availability summaries from configured availability rules.
- `GET /v1/public/doctors/{slug}` returns public doctor profile data with clinic choices.
- `POST /v1/public/clinic-reports` accepts no-login clinic reports.
- Public lookup uses `public_clinic_slugs` and `public_doctor_slugs` so RLS tenant reads stay scoped.
- Consumer routes `/c/[slug]` and `/dr/[slug]` now fetch public API data server-side.
- The public clinic report dialog submits to the backend.
- `/c/[slug]` and `/dr/[slug]` emit data-driven metadata and JSON-LD.
- Consumer app now serves `robots.txt`, `sitemap.xml`, and `llms.txt`.
- Frontend `.env.example` documents `API_BASE_URL`, `NEXT_PUBLIC_API_BASE_URL`, `NEXT_PUBLIC_OPERATOR_URL`, and `NEXT_PUBLIC_SITE_URL`.

Validation done for Flow 2:

- Backend `npm run typecheck` passed.
- Backend `railway run --service api npm run db:migrate` applied `0007_public_discovery.sql`.
- Backend focused public discovery tests passed: 1 file, 5 tests.
- Backend full tests passed: 7 files, 20 tests.
- Backend `npm run build` passed.
- Consumer frontend `npm run lint` passed.
- Consumer frontend `npm run build` passed.
- Local browser smoke passed for `/c/{slug}`, clinic report submission, `/dr/{slug}`, page JSON-LD, `robots.txt`, and `llms.txt` using a temporary public clinic created through the real onboarding API.

Known Flow 2 limitations:

- Reviews are modeled and returned, but real booking-linked review creation belongs to later patient self-service/review flows.
- Public availability summary is based on weekly availability rules only. Real slot conflicts, holds, vacations, and waitlist availability belong to Flow 3 and later scheduling slices.
- License fields are not yet in the backend doctor schema; the frontend currently displays a placeholder until that data is added.
- Announcement/about/logo/cover/map coordinates are not yet editable backend fields; the frontend maps available branch/profile data only.

## 9. Next Step

Next implementation step:

1. Ahmed may manually deploy the already-pushed operator frontend auth UX fix.
2. Then continue backend implementation with:

```text
Flow 3 - Patient Booking Funnel
```

Flow 3 should start from the current committed/pushed state. Do not treat the booking funnel as implemented yet; Flow 3 is where real slots, holds, patient OTP, confirmation, appointment creation, manage token creation, and booking conflict handling begin.

## 12. Flow 3 — Patient Booking Funnel (implemented + DB-verified)

Flow 3 is implemented (backend + consumer-frontend integration) and verified against a
real Postgres (an isolated Neon branch cloned from production). The frontend funnel UI /
wireframes / wording were NOT changed — only data sources + confirm-time actions were wired.

### Implemented endpoints (all `/v1`, public / booking-session-token auth)

- `POST /public/booking-sessions` — pin clinic+doctor, returns a signed session token + next_step.
- `GET /public/booking-sessions/{id}` — session state (status, hold, etc.).
- `GET /public/booking-sessions/{id}/slots?day&service_id[&branch_id]` — real slot grid.
  **`service_id` is required**: the chosen service's `duration_minutes` drives the grid cadence
  + block length (locked product rule "duration drives slot length + grid alignment").
- `POST /public/booking-sessions/{id}/holds` — 10-min pencil hold (release-expired-then-insert
  in one tx; 409 on conflict).
- `DELETE /public/booking-sessions/{id}/holds/{hold_id}` — release a hold.
- `PATCH /public/booking-sessions/{id}/patient` — save the patient/dependent draft + consent.
- `POST /public/booking-sessions/{id}/otp/request` · `…/otp/verify` — booking OTP (reuses the
  global OTP machinery, purpose `booking`, dev code `123456`).
- `POST /public/booking-sessions/{id}/confirm` — atomic confirm; **requires `Idempotency-Key`
  header** (428 if missing). Returns appointment_id, manage_token, ticket_number, price snapshot.
- `POST /public/waitlist` — session-scoped waitlist join (Pro+; 402 on Free).

Error contract: 402 `package_required`, 428 `precondition_required`, plus business `details[].reason`
codes the consumer maps to modals — `person_overlap`/`slot_overlap` → M-OVERLAP,
`booking_cap_exceeded` → M-CAP; `slot_taken`/`slot_held`/`expired`/`unavailable` → back to time grid.

### Migration / database notes

- `migrations/0009_booking_funnel.sql` — 15 tables (booking_sessions, appointment_holds,
  appointments, appointment_state_events, appointment_manage_tokens, waitlist_entries,
  waitlist_offers, notification_messages, whatsapp_ledger; global person tables patients/
  patient_phones/dependents; non-RLS lookup patient_appointment_slots; patient_clinic_profiles,
  patient_consents). RLS enable/force/policies on the 11 tenant tables; `app_runtime` grants.
- **Slot exclusivity is a per-doctor time-RANGE `EXCLUDE` constraint**, not exact-start uniqueness:
  `ex_appointments_active_range` / `ex_appointment_holds_active_range` on
  `tstzrange(starts_at, ends_at)` (`[)` bounds) WITH `doctor_id =, branch_id =`. This requires the
  **`btree_gist`** extension (`CREATE EXTENSION IF NOT EXISTS btree_gist;` at the top of 0009 —
  trusted extension, creatable by the Neon branch owner). Subsumes the old exact-start unique indexes.
- `availability_rules.slot_duration_minutes` (Flow 2) is now **vestigial for booking** — kept as
  working-hours metadata; the service duration drives the grid. (Future Flow-2 cleanup: the ONB-06
  wireframe has no slot-duration field; the operator input could be removed.)

### Env vars

- Backend (unchanged set): `DATABASE_URL`, `DATABASE_RUNTIME_ROLE=app_runtime`, `JWT_SECRET`,
  `OTP_DEV_CODE=123456`, `NODE_ENV`, `WHATSAPP_DELIVERY_MODE=ledger`.
- Consumer frontend (new): `NEXT_PUBLIC_BOOKING_DATA_MODE` — `real` (default; talks to the backend)
  or `mock` (in-memory funnel for QA/demo rollback). Plus existing `NEXT_PUBLIC_API_BASE_URL`.

### Test commands

- No-DB: `npm run typecheck` · `npm run build` · `npm test` (DB-gated suites auto-skip without
  `DATABASE_URL`).
- DB-gated booking suite (remote DB needs a higher timeout):
  `DATABASE_URL=<direct-branch-url> JWT_SECRET=<≥16ch> NODE_ENV=test OTP_DEV_CODE=123456 \
   DATABASE_RUNTIME_ROLE=app_runtime npx vitest run --testTimeout=45000 --hookTimeout=120000`
- Apply the migration to a DB: `DATABASE_URL=<direct-branch-url> npm run db:migrate`
  (use the **direct**, non-pooled Neon endpoint — the `-c role=app_runtime` startup option and DDL
  need a session connection, not the transaction pooler).

### Verification done (isolated Neon branch `flow3-verify`, cloned from production)

- `db:migrate` applied 0009 cleanly; verified `btree_gist`, both exclusion constraints, the Flow 3
  tables, migration count 10, and that the old exact-start unique indexes are gone.
- Backend `typecheck` + `build` green.
- **Full suite: 9 files / 40 tests pass** (auth, operator-onboarding, public-discovery, entitlements,
  booking-funnel + non-DB). Booking suite (10 tests) covers: session creation, real slot generation,
  service-duration slot blocking (60-min service reserves its full range; the spanned 30-min slot is
  unbookable → 409), hold + concurrent one-winner + expired-hold, slot-taken-after-confirm, OTP
  request/verify, confirm + ticket + manage token, per-person cross-clinic overlap (422),
  anti-hoarding cap (422), waitlist Pro 201 / Free 402.
- **Bug found + fixed by the DB suite:** idempotent confirm replay returned 500 — the cached
  `response_body` round-trips through JSONB so its Date fields came back as ISO strings, and the route
  called `.toISOString()` on them. Fixed in `beginIdempotency` (revive `startsAt`/`endsAt` to Date on
  the cached path). Single confirms were unaffected.
- Test-harness fixes (not product changes): mid-test mutations of RLS-protected rows
  (`appointment_holds`, `tenants`) and the ledger SELECT now run via a tenant-scoped helper
  (`set_config('app.tenant_id', …)`); the dependent assertion join was corrected to match the real
  model (the dependent patient carries the account-holder's phone).

### Known limitations / open decisions

- **Logged-in skip-OTP is deferred to Flow 4** (no patient login/JWT yet). Consumer real mode always
  runs OTP; mock mode keeps the skip-OTP demo path. Branch preserved + commented.
- **Waitlist join via the funnel stays on mock behavior** (flagged in code): the backend `joinWaitlist`
  needs a verified OTP + full patient draft, but the funnel's phone-only waitlist step can't supply
  that without a UI change. Needs a fuller waitlist form or a phone-first endpoint (likely with Flow 4).
- **Bilingual names gap:** backend stores a single `name` for clinic/branch/service; Arabic users see
  the operator's typed string in real mode. Flow 1/2 content-model gap, out of Flow 3 scope.
- **Waitlist offer/claim loop** (`waitlist_offers`, `/w/[token]`) is Flow 4; Flow 3 does join + slot
  freeing only.
- 5 new bilingual consumer strings (loading/error/retry/slotTaken/genericError) were authored in فصحى
  and should get a `rezrv-arabic-audit` / `writing-arabic-web-content` pass.
- Timezone: the consumer sends the browser's local calendar date; the backend interprets it in the
  clinic timezone (clinic tz not yet exposed publicly).

### Deploy notes

- There is **no separate dev database**: the Railway `production` env (service `api`, live at
  `https://api-production-e127.up.railway.app`) reads the Neon project `3yadti` **`production` branch**
  (`br-gentle-smoke-aspc684i`) — the only branch. Flows 0–2 were migrated onto it; Flow 3's additive
  migration follows the same routine. Deploy is manual: `railway up --service api`.
- Backend CORS now allowlists the consumer Vercel origin (`https://frontend3yadti.vercel.app`) so the
  deployed client-side booking funnel can call the backend (added in `src/app.ts`).
- First flow with **active pg-boss workers** (holds.release-expired + notifications.whatsapp); `/ready`
  `jobs` should move off `not_initialized` once the deployed api boots them.

## 10. Audit Fix — Plan Entitlements & Enforcement (2026-06-18)

Audit finding: the selected package persisted to `tenants.package_key`, but nothing
resolved it into features/limits and nothing enforced it (seat caps bypassable; the
operator app read its tier from a client-only dev store). Brought plan application
forward from Flow 9 with a minimal, migration-free slice:

- `src/billing/entitlements.ts` — single source of truth mapping each package to
  feature flags + seat limits (BRD §12.1 + doc 02 tier gates). Catalog-as-code for now;
  Flow 9 moves it into `packages`/`package_features` tables without changing callers.
- Seat caps enforced: `assertCanAddDoctor`/`assertCanAddBranch` on post-go-live creates,
  `assertCountsWithinPlan` at `onboarding:complete` (the plan is the last wizard step, so
  per-create caps would trap onboarding). Package-limit denial = `403 forbidden` with a
  `package_limit:<cap>` detail for the UI to map to an upgrade prompt.
- Active plan + resolved `entitlements` now returned on the onboarding clinic object and
  on every membership/clinic response (login, `/me`, `GET /operator/clinics`) — the
  backend-authoritative source the operator app should consume instead of the dev store.
- No schema/migration change (reads existing `tenants.package_key`). Payment still assumed
  successful: a selected paid plan is active immediately.
- Tests: `tests/entitlements.test.ts` (unit, always runs) + a Free-cap go-live scenario in
  `tests/operator-onboarding.test.ts` (DB-gated). Local: typecheck + build + `npm test`
  green (13 passed, DB suites skip without `DATABASE_URL`). The DB-gated paths were since
  verified against the live backend (see §11): entitlements come from the session and the
  seat cap returns `403 package_limit:1`.

Frontend (operator) — DONE in the same audit:
- `lib/dev/package.tsx` now sources `usePackage().pkg` + `entitlements` from the active clinic's
  backend membership (session `package_key`/`entitlements`, selected by the `[clinic]` route slug),
  defaulting to Free — no longer the hardcoded-"pro" localStorage toggle. All 11 `atLeast()` gate
  sites (guard, nav, today, services, settings, subscription, m-touch, etc.) now follow the real plan.
- `lib/api/client.ts` `ClinicMembership` carries `package_key` + `entitlements` (optional for old cache).
- `app/(auth)/onboarding/page.tsx` refreshes stored memberships after go-live (instead of seeding the
  client toggle) so the selected plan is live on `/today`.
- Dev toolbar kept as a dev-only override under a separate key (`3yadti.op.pkg.dev`); hidden in prod.
- Verified: `tsc --noEmit`, `eslint`, `next build` all green. Browser validation: DONE — see §11.

## 11. Commit, Deploy & Live Verification (2026-06-19)

The Plan Entitlements audit fix (§10) was committed, pushed, deployed, and verified end-to-end
against the live backend.

- **Committed/pushed:** backend `dda2459`, operator frontend `9fbf7e4`, umbrella `04ad5df`.
- **Deployed:** backend via `railway up --service api` → Railway deployment `e6b0bad0` (SUCCESS,
  live; previous deployment removed). Migration-free, so no DB migration was run. `/ready` is
  healthy (`jobs: not_initialized` is expected — no pg-boss workers until Flow 3); `/openapi.json`
  now exposes `package_key` + `entitlements`.
- **Live smoke test (operator UI → live backend → live DB), all PASSED:**
  - register (phone + recovery email, OTP `123456`) → 7-step onboarding → selected **Pro** →
    go-live → dashboard. Backend persisted a real clinic (slug `local-smoke-test-77`), and
    `package_key` flipped `free`→`pro` on go-live.
  - `package_key` + `entitlements` are **served by the backend** — the localStorage session and a
    direct `GET /v1/operator/clinics` both return the Pro catalog (not a client default).
  - Survive **refresh** (reload keeps `pro`) and **re-login** (fresh OTP returns `pro`).
  - **Enforcement:** `POST /v1/operator/clinics/{id}/branches` (2nd branch on Pro, cap 1) →
    `403 forbidden` + `details:[{field:"branch",reason:"package_limit:1"}]`; no row written.

### Known issues / handover (2026-06-19)

- ⚠️ **Operator Vercel deployment is STALE.** `https://frontend3yadtioperator.vercel.app` still
  serves the pre-integration **mock** build (makes no backend calls; onboarding returns the mock
  `sunshine` clinic; only `3yadti.op.pkg` in localStorage). The operator push (`9fbf7e4`) did not
  produce a fresh Vercel build, so the smoke test above was run against the current wired build
  served locally on `:3001`. **Action: check the operator Vercel project's connected branch /
  auto-deploy and redeploy `9fbf7e4`.** (The consumer Vercel deploy IS current.)
- Backend CORS (`src/app.ts`) allowlists only `http://localhost:3000` / `:3001` — local frontends
  must run on those ports to call the live backend; production domains are not yet allowlisted.
- A labeled test tenant `local-smoke-test-77` (tenant `55e32ce8-f9e1-4b99-afba-78dc71d99c4c`,
  owner phone `+201155500077`) was left in the live DB at Ahmed's request; scoped cleanup SQL is
  available.

### Next step (unchanged)

Flow 3 — Patient Booking Funnel (see §9). Start from the current committed/pushed state.

## 13. Flow 4 — Manage / Profile / Waitlist / Reviews / Arrival (backend implemented + DB-verified 2026-06-19)

Backend for all 6 Flow 4 slices is implemented and verified on an isolated Neon branch
(`flow4-verify` = `br-steep-paper-asp8d90s`, cloned from `production`). **Full suite 50/50** (10 files;
the new `tests/flow4-self-service.test.ts` adds 10 DB-gated tests), `typecheck` + `build` clean.

### Implemented endpoints (all `/v1`)
- Patient auth: `POST /patient/auth/otp/request`, `POST /patient/auth/otp/verify` (reuse Flow 1
  `auth/service.ts` with `surface:"patient"` → 30-day patient JWT).
- Patient profile: `GET /patient/profile`, `PATCH /patient/profile`, `PATCH /patient/privacy`,
  `POST /patient/erasure-requests` (patient-JWT-authed).
- Manage link (opaque token = capability): `GET /manage/{token}`, `POST /manage/{token}/cancel`,
  `GET /manage/{token}/reschedule-options`, `POST /manage/{token}/reschedule`,
  `GET /manage/{token}/review`, `POST /manage/{token}/reviews`, `PATCH /manage/{token}/reviews/{review_id}`.
  (Doc spells these `:cancel`/`:reschedule`; Hono can't mix a `{param}` with a `:action` suffix in one
  segment, so sub-paths are used — same contract.)
- Patient profile follow-ups (blocker close): `POST /patient/appointments/{appointment_id}/manage-link`
  (mint an authenticated manage link by appointment id — raw tokens are never returned),
  `POST /patient/waitlists/{waitlist_id}/leave`, `POST /patient/phone-change/request`,
  `POST /patient/phone-change/confirm` (double-OTP, PRF-04 / M-PHONE).
- Waitlist offer/claim: `GET /waitlist-offers/{token}`, `POST /waitlist-offers/{token}/claim`,
  `POST /waitlist-offers/{token}/decline`.
- Arrival: `GET /arrival/{clinic_slug}`, `POST /arrival/{clinic_slug}/check-in`.

### New modules
`src/routes/v1/{patient,manage,waitlist,arrival}.ts`, `src/patient/service.ts`, `src/manage/service.ts`,
`src/reviews/service.ts`, `src/waitlist/offer.ts`, `src/arrival/service.ts`, `src/appointments/state.ts`
(shared `transitionAppointment`). Exported reusable helpers from `src/booking/service.ts`
(`loadActiveServiceDuration`, `slotIsBookable`, `appointmentRangeConflict`, `nextTicketNumber`,
`resolvePriceEgp`, `isSlotConflict`). Jobs: `waitlist.offer-next` + `waitlist.expire-offer` workers
registered (`src/jobs/workers.ts`, now takes `env`); new `renderBody` template keys.

### Migrations (incremental, one per slice)
- `0010_manage_token_resolver.sql` — `fn_resolve_manage_token` (SECURITY DEFINER).
- `0011_patient_profile_erasure.sql` — `fn_patient_clinics` + `fn_patient_appointments` (SECURITY
  DEFINER cross-tenant readers) + `patient_erasure_requests` (global audit).
- `0012_waitlist_offer_resolver.sql` — `fn_resolve_waitlist_offer_token`.
- `0013_reviews_edits.sql` — `reviews.appointment_id` + `edit_until` + one-per-booking unique index +
  `review_edits` table.
- `0014_arrival_tokens.sql` — `arrival_tokens` table.
- `0015_waitlist_hold_type.sql` — adds `waitlist_offer` to `ck_appointment_holds_type`.
- `0016_review_split_text.sql` — `reviews.doctor_body` + `clinic_body` (separate doctor/place comments
  for a faithful review-edit round-trip; `body` stays the combined public text).
- `0017_patient_profile_enrich.sql` — drops+recreates `fn_patient_appointments` with tenant_id,
  doctor_slug, ticket_number + review status; adds `fn_patient_waitlists`. (`"position"` is quoted — it's
  a reserved word in a RETURNS TABLE column; the DB-gated test caught the unquoted form.)

### Key design
- **Token → tenant** for opaque manage/waitlist links uses `SECURITY DEFINER` functions owned by the
  migration role (`neondb_owner`, BYPASSRLS): they resolve the minimal `{tenant_id, …}` for a token
  hash, then the app enters `runWithTenant` normally. `db:migrate` runs as the owner; the app runs as
  `app_runtime` (RLS applies) — so the bypass is exactly scoped to the lookup.
- **Cross-clinic profile** reads via the same SECURITY DEFINER pattern, scoped by the patient-id array
  derived from the authed user's own `patients` (global tables). No clinic sees another.
- **State machine** canonical values (ck_appointments_state): check-in writes **`CheckedIn`** (not
  "Arrived"); reschedule target uses source `patient_online`; terminal states free the cross-clinic slot.

### Flow-5 coupling (documented, NOT faked)
- **Reviews** require `state = 'Seen'`. Flow 5 (operator queue) sets `Seen`; until then no appointment
  reaches it and the guard returns 409 (correct). Tests force `Seen` via `adminExec` (test-only) exactly
  as Flow 5 will.
- **Arrival** writes `CheckedIn`, the state the Flow 5 queue consumes. `now_serving` is `null` until
  Flow 5 (no fake number). Arrival `payment_methods` returns `[]` (per-clinic payment-method config is a
  separate concern, not yet stored).

### Retires Flow 3 deferrals
Patient JWT now exists (skip-OTP can be wired on the funnel); manage self-service is live; waitlist
offer/claim loop is live (the funnel waitlist-JOIN UI change stays deferred by decision).

### Env vars / test commands
No new env vars. Migrations + DB-gated tests run with `DATABASE_URL` (owner role; the app appends
`-c role=app_runtime`), `JWT_SECRET`, `OTP_DEV_CODE`. Commands: `npm run typecheck`, `npm run build`,
`npm run db:migrate` (applies 0010–0017), `npm test` (full suite **54/54**; pass `--testTimeout=60000
--hookTimeout=180000` against remote Neon). Verified 54/54 on isolated branch `flow4-blockers-verify`
(since deleted). Note: if `drizzle-kit migrate` stalls locally on a cold Neon compute, the migration SQL
is plain and idempotent (CREATE OR REPLACE / IF NOT EXISTS) and can be applied with the pg simple-query
protocol; deploy applies it the normal way.

### Frontend wiring (consumer, local-only)
Wired to the real API behind `NEXT_PUBLIC_BOOKING_DATA_MODE` (real default, mock fallback), via
`lib/patient/flow4-api.ts` + the upgraded `lib/patient/session.tsx` (real patient JWT):
- **Login** (`/patient`): phone → OTP → real patient JWT stored in the session.
- **Manage** (`/m/[token]`): real view + cancel + reschedule (`/m/[token]/reschedule`, real slots).
- **Waitlist** (`/w/[token]`): real offer view + claim + decline.
- **Arrival** (`/a/[clinic]`): real fetch + QR check-in (door token via `?t=`, phone from session).
- **Review** (`/m/[token]/review`): real CREATE + **EDIT** (prefill via `GET …/review`, PATCH round-trip;
  separate doctor/place comments). Visit header from the manage view.
- **Profile HOME** (`/patient`, PRF-02): real visit-centric list — upcoming + past visits, price snapshot,
  review status, dependents, waitlist positions, 3-tap "book again" (doctor_slug). Manage/Review buttons
  mint an authenticated link by appointment id then navigate to the unchanged `/m/{token}`; "leave
  waitlist" persists. Instructions show the empty state (Flow 5).
- **My details** (`/patient/me`): real load + save of name/DOB/gender; **change-phone** now real
  (double-OTP request→confirm). Gender maps free-text ⇄ the localized Select label; `Select` gained an
  optional controlled `value`/`onChange` (no visual change).
- **Privacy** (`/patient/privacy`): real per-clinic load (`GET /patient/profile.clinics`), reminders +
  offers toggles (`PATCH /patient/privacy`, optimistic w/ revert), and erase per-clinic / everywhere via
  the EraseModal's existing OTP stage (request a patient OTP → `POST /patient/erasure-requests`). The
  future-booking block is derived from the real `upcoming` visits by `clinic_slug`; the backend stays the
  authoritative block (409 `future_booking`). `EraseModal` gained optional async
  `onRequestCode`/`onConfirm` props (no visual change — same explain→otp→done stages).
Frontend `tsc --noEmit`, `next build`, and `eslint` clean (one pre-existing unrelated warning in
`booking-funnel.tsx`).

### Blockers closed (all three previously-deferred items are now wired — no UI/wireframe change)
- **Profile HOME** (PRF-02 rich visit list) — CLOSED. `GET /patient/profile` now returns, per visit:
  doctor_slug (3-tap book-again), ticket_number, and review status (rating + separate doctor/clinic
  comments + `editable`), plus the patient's `waitlists` (with positions). Raw manage tokens are still
  never returned; the home mints an authenticated manage link by appointment id
  (`POST /patient/appointments/{id}/manage-link`) on click, then navigates to the unchanged `/m/{token}`
  surface. "Leave" persists via `POST /patient/waitlists/{id}/leave`. Doctor **instructions** stay
  `null` — they're written in the Flow 5 consultation; the card shows its existing empty state (not faked).
- **Review EDIT** (`/m/[token]/review/edit`) — CLOSED. New `GET /manage/{token}/review` prefills the
  existing rating + the separate doctor/clinic comments + `editable`; PATCH round-trips. Migration 0016
  added the split-comment columns so the two-textarea UI is faithful.
- **Change-phone** (`/patient/me`, M-PHONE) — CLOSED. `POST /patient/phone-change/request` fires OTPs to
  BOTH the old and new numbers (PRF-04 double OTP); `…/confirm` verifies both and swaps `user_phones` +
  `patient_phones`. If the new number already belongs to another account/patient → 409 "contact support"
  (merging humans is a support job). No migration (reuses the OTP machinery).

### Remaining deferrals (genuinely blocked — NOT wireable now)
- Doctor **"instructions for patient"** on profile/visit cards depend on the **Flow 5** consultation
  (no field exists yet); returned as `null`, the UI shows its empty state.
- Arrival `now_serving` + `payment_methods` (Flow 5 queue / per-clinic payment config) — unchanged.

### Deployed 2026-06-19 (backend only)
- Migrations **0010–0017** applied to the production Neon branch `br-gentle-smoke-aspc684i` via
  `npm run db:migrate` (normal drizzle-kit path; **no stall** on the warm prod compute).
  `drizzle.__drizzle_migrations` = 18; `/ready` → `migrations: ready`.
- `railway up` → deploy `78d6c7d1` **SUCCESS** (commit `562dca3`, service `api`) at
  `https://api-production-e127.up.railway.app`. `/health` ok; `/ready` all checks green.
- **Deployed endpoint smoke: 12/13** (clinic onboarding → book → manage view/cancel → reschedule →
  review create+GET+edit → profile enriched → /patient/me save → privacy toggle → mint manage-link +
  foreign 404 → waitlist offer view+claim → change-phone double-OTP → arrival GET + QR-only 403 guard).
  The one non-pass was the smoke harness's aggregate "4 bookings = 201" assertion: 1 of 4 rapid
  same-patient same-day bookings returned the **legitimate Flow-3 confirm-time 422** (slot/overlap
  re-check) — confirm is unchanged Flow-3 code, so NOT a Flow 4 deploy bug; booking itself works (other
  bookings + the waitlist-claim booking all 201).
- **Arrival check-in SUCCESS** is not remotely smoke-testable (needs the server's `JWT_SECRET` to mint a
  matching QR-token hash); the QR-only **403 guard** + arrival GET are verified. Real check-in waits for
  TestSprite/manual with a server-minted token.
- **Smoke data:** created a throwaway clinic + 3 patients/5 users/appointments+review+waitlist, then
  deleted (tenant cascade + patients/users/otp by phone). Independent recheck: **0 leftover** smoke
  clinics / patient_phones / user_phones.

### TestSprite Flow 4 E2E — DONE 2026-06-19 (local consumer frontend → deployed backend)
30-case plan; 28 run (the 2 change-phone tests held out — they mutate the suite login). **22/28 passed; 5
failures were artifacts (placeholder tokens, shared-data races, an over-broad code summary, arrival tests
that didn't log in), 1 a genuine UI defect — now FIXED.** Defect: `/patient/me` + `/patient/privacy`
showed MOCK data when logged out instead of gating to login. Fix (frontend_3yadti, committed `2601a87`): added a
`ready` hydration flag to `lib/patient/session.tsx`; both views skeleton-while-hydrating then show a login
gate when real-mode-with-no-token (never mock). Verified in a headless browser. Change-phone double-OTP
verified via the deployed API. All prod E2E seed data deleted (0 leftover; `medical` back to 0 appts).
Report: `frontend_3yadti/testsprite_tests/testsprite-mcp-test-report.md`. Vercel still untouched (frontend
stays local).

## 14. Flow 5 — Operator Today / Live Queue / Walk-ins / Delay / Over-run / Live signals (COMPLETE, deployed 2026-06-20)

Flow 5 (slices S0–S6) is implemented end-to-end (backend + operator/consumer frontend), DB-verified on
isolated Neon branches, deployed, and live-smoked. S0–S3 (Today dashboard; Start/Close + force-close; the
live queue: call-next / one-in-consultation / mark-seen / no-show / reorder / not-arrived; walk-ins with
skip-OTP) and S4–S6 (delay broadcast, SSE live-queue stream, patient manage/arrival live signals) landed
earlier (backend `b72c78b`, operator `59f306b`, consumer `e4ab20b`, umbrella `7698847`).

### Over-run alert (P4.4 #6) — IN MVP, NOT deferred → implemented 2026-06-20
A prior hand-off listed the "auto over-run alert" as a remaining nicety. Re-checked against the docs: it
is **explicitly IN the MVP, not deferred**, so it was implemented (not recorded as deferred):
- `docs/product/02_MVP_JOURNEYS.md` line 42 — `| Over-run alert (to reception + owner) / under-run passive note | IN |`.
  (Deferred rows in that same table are tagged "AFTER — Wave 3": recurring patients line 44, Lobby TV line 46.)
- `docs/product/01_FULL_JOURNEYS_BY_PERSPECTIVE.md` §P4.4 #6 + the P9 system-actions table (line 635):
  "Doctor 30 min over → over-run alert to reception + owner → once, not repeatedly; humans decide the broadcast."
- `02_MVP_JOURNEYS.md` line 176 confirms the only P9 behaviors deferred are broadcast fire-time re-validation,
  clinic-number quality auto-pause, department tickets, and inactivity auto-anonymize — the over-run alert runs
  from day one.

Design (no migration — derived read-only from existing columns):
- `loadOverRun` (`src/queue/service.ts`): the in_consultation entry's `consultation_started_at` + the
  appointment service's `duration_minutes`; over-run minutes = now − (start + duration); fires at ≥ 30
  (`OVERRUN_THRESHOLD_MINUTES`). Returns `{minutes, waitingCount, ticket, entryId}`, else null (no one
  seated / unknown start / under threshold).
- Role-gated on the backend to **reception + owner only** (`canSeeOverRun`: roleKey `owner`|`reception`) —
  never the doctor (she's in the room), not the ops manager — matching the spec recipients. Exposed as
  `over_run` on `GET /v1/operator/clinics/{id}/doctors/{doctor_id}/queue` (null for everyone else). The
  queue *action* responses return null (a freshly-seated consultation can't be over-run; the alert surfaces
  via the board read / signature refetch).
- `queueSignature` gained an over-run boolean term so a **healthy SSE pushes a `change`** the moment a
  consultation crosses the line (time alone mutates no row, so nothing else would fire it; the 60s poll is
  only the SSE-error fallback).
- Operator frontend (`app/(app)/[clinic]/queue/page.tsx`, `lib/api/client.ts`): the existing one-time
  `OverrunBanner` ([Broadcast delay] → the delay modal / [Dismiss]) now fires in **real** mode from
  `over_run`, keyed by `entryId` so a dismissed alert re-appears only for the NEXT over-running consultation.
  Real mode shows it purely on backend presence (the dev role lens is cosmetic; the backend is authoritative);
  mock keeps the role-lens gate.

Verification:
- Backend `tests/flow5-overrun.test.ts` — fresh→null; ≥30 over→alert for owner+reception, null for the
  doctor; signature flips on crossing. Full DB suite **68 passed / 38 skipped, 0 failed** on an isolated Neon
  branch (`--testTimeout=30000`; the lone `flow5-walkin` "next gap" slowness is a pre-existing shared-compute
  flake — passes alone, and also fails with this file removed — not caused by this change). `typecheck` + `build` clean.
- Deploy: `railway up --service api` (working tree); `/ready` all green; **no migration**.
- Deployed smoke: a fresh consultation returns `over_run:null` (the field serializes through the live OpenAPI
  route); SSE 200 + frame; a scoped backdated consultation returns `over_run {minutes≈35, ticket:"1",
  waiting_count:1}`. Two throwaway smoke clinics created + deleted — 0 leftover, verified twice.
- Operator real-mode browser drive (headless Chrome → local real build → deployed backend): the board rendered
  `Dr … متأخّرة ٤٠ دقيقة — ١ منتظرون سيتأثرون.` + the `[إبلاغ بالتأخّر]` action from a live `over_run` payload,
  0 console errors.

### §13 auto late-pace badge (CONSTANTS §13) — IN MVP → implemented 2026-06-20
The patient-facing **"Doctor is running ~N min late"** badge — distinct from the operator's *manual* delay
broadcast — is the auto signal of `CONSTANTS_AND_ENUMS.md` §13 ("fires when the doctor is ≥ 5 min behind expected
pace, computed from the current consultation's actual-vs-expected duration") and `01_FULL_JOURNEYS` line 446
("a 'doctor is running ~12 min late' badge when true"). Implemented this pass (no migration):
- `loadQueueSignals` (`src/queue/signals.ts`) now also returns `paceLateMinutes` — the SAME actual-vs-expected
  duration `loadOverRun` uses, but surfaced from **5 min** (`LATE_PACE_THRESHOLD_MINUTES`), not 30. Read-only,
  messages no one (display-only — §0 noise law).
- Exposed as `pace_late_minutes` on `GET /manage/{token}` and `GET /arrival/{clinic_slug}` (both schemas).
- Consumer manage-view / arrival-view show ONE honest "running ~N min late" number = `max(manual delay broadcast,
  pace-late)`; the "new estimate" line derives from that effective value. The badge copy was genericised
  ("The doctor is running ~" / "الطبيب متأخّر عن موعده بحوالي") — the old string hard-coded "Dr. Yara", wrong for
  any other doctor and newly visible now the badge auto-fires. *(The AR edit mirrors the sibling string exactly;
  the global `writing-arabic-web-content` skill was unavailable this session, so flag for a `rezrv-arabic-audit`
  pass.)*
- Verified: `tests/flow5-overrun.test.ts` gained 3 pace cases (fresh→null; 3 min over→null; ~15 min over→badge);
  full DB suite **109/109 tests pass** on isolated Neon branch `flow5-pace-verify` (one suite-level red is a
  pre-existing `flow5-stream` afterAll teardown FK flake — passes alone, untouched file, response-only fields
  can't cause it). Deployed (`railway up`, no migration; `/ready` green; `pace_late_minutes` in live openapi);
  deployed smoke on a throwaway clinic: fresh arrival `pace_late_minutes:null` (key present) → backdate the seated
  consultation 45 min (30-min service) → arrival `pace_late_minutes:15`; cleaned, 0 leftover (verified).

### Under-run passive note (same `02_MVP_JOURNEYS` line 42, IN MVP) — DEFERRED (approved backlog, with reason)
The sibling **"doctor is ~N min ahead — you may want to come earlier"** passive note on waiting patients'
manage-links (`01_FULL_JOURNEYS` line 336/446 — no WhatsApp, no operator alert) is intentionally **not built
this pass**, recorded here as an approved backlog item (NOT an untracked gap). Reason it is *not* the small
sibling of the late badge:
1. **It is not derivable from the same per-consultation signal.** "Running late" is one row — the current
   consultation exceeding its booked duration (§13). "Ahead" has no in-progress-consultation signal; it requires
   projecting each waiting patient's *call time* across the queue (count-ahead × expected durations, walk-in
   positions, reorders) and comparing it to that patient's *scheduled* time — a new serve-time projection model,
   not an extension of existing code.
2. **Product risk / needs Ahmed's call.** The note tells a patient to physically "come earlier"; a wrong
   projection makes them rush in and then wait — the opposite of the spec's "two honest numbers, no fake time
   promises." The model, threshold, and anti-flapping are product-judgment calls (CLAUDE.md: "ASK Ahmed — never
   assume"). It is also the spec's lowest-value, passive signal.
3. **Real mode made honest now.** The manage-view previously rendered a STATIC "~20 min ahead" `aheadNote`
   unconditionally (real + mock). It is now gated to **mock-only** so real mode never over-claims "ahead"; the
   genuine computed note lands with the projection slice.

### Frontend data-mode defaults — REAL is now the default for local dev (2026-06-20)
So opening the local apps uses real backend data by default; the env override switches back to mock.
- **Consumer** (`frontend_3yadti`): `NEXT_PUBLIC_BOOKING_DATA_MODE` — already defaulted to `real`
  (`lib/api-base.ts`); set `=mock` for the in-memory funnel (QA/demo rollback). Documented in `.env.example`.
- **Operator** (`frontend_3yadti_operator`): `NEXT_PUBLIC_OPERATOR_DATA_MODE` — **default flipped `mock`→`real`**
  (`lib/api/client.ts`, mirroring the consumer); the wired `[clinic]` pages (Today, live queue) now read the
  live backend by default. Set `=mock` for the dev role/scenario lens. Anything other than the literal `"mock"`
  resolves to `"real"`. New committed `frontend_3yadti_operator/.env.example` documents it + `NEXT_PUBLIC_API_BASE_URL`
  (defaults to the deployed Railway API; run the operator on port 3000 for the backend CORS allowlist). Mock mode
  is preserved, not broken. Local verification: both dev servers boot real-default and serve their wired routes 200.

### CORS — pre-operator-production-deploy requirement (NOT a Flow 5 blocker)
Backend CORS (`src/app.ts`) allowlists `http://localhost:3000`/`:3001` + the consumer Vercel origin. **Before
the operator app is deployed to production at `app.3yadti.com`, that origin must be added to the CORS
allowlist** (and the consumer `3yadti.com` origin once it moves off the current Vercel URL). This is a
deploy-time config item, not a Flow 5 code gap.

Commits for the over-run pass and this §13 late-pace / ahead-note-deferral / real-mode-defaults pass are
recorded in the final reports and the umbrella pointer bumps.

## 15. Completed-flows audit (Flow 0–5) + real-mode leak fixes — 2026-06-20

Before starting Flow 6, audited every "complete" flow against the docs + current code (3 scanners,
findings validated against source by hand). **Backend Flows 0–5: complete + registered + tested** (every
planned endpoint exists & is mounted; 109 DB-gated tests; `/ready` green). The scanner "red flags" were all
plan-doc staleness, NOT gaps: colon-action paths are slash sub-paths in Hono; Flow 5 paths include
`clinic_id`; the queue read is keyed by `doctor_id`; `recovery/verify` is fused into the dual-OTP
`operator/register`; the SSE route is deliberately non-OpenAPI; `onboarding:complete` is implemented (the
plan's "deferred" note is stale). No missing backend behavior.

**Frontend real-mode leaks found (Flow 1 + Flow 4) — FIXED this pass (frontend-only, no backend/DB/deploy):**
- **Consumer `frontend_3yadti`:**
  - `manage-view.tsx` PSS-03 Cancelled showed mock `MANAGE_CANCELLATION.was` → now renders the **real**
    appointment details (doctor · service · when).
  - PSS-04 AfterVisit rendered mock `MANAGE_INSTRUCTIONS` unconditionally (this **contradicted** the old §11
    "shows empty state, not faked" claim — it WAS faked). Now gated to **mock-only**; real mode shows the
    honest `noInstructions` empty state (doctor-written instructions remain a Flow 5/7 backend deferral).
  - Hardcoded `/c/sunshine-clinic` "book again / new slot / book first" links → real mode now points to the
    appointment's **actual clinic** (`/c/{clinic.slug}`, already in the manage DTO) or discovery `/` when no
    clinic context (profile empty state). No backend change — the slug was already served.
  - `details-view.tsx` error path fell back to mock identity (`MY_DETAILS` → "سارة محمد") → now blank
    editable fields, never a fake saved profile.
  - `booking-funnel.tsx` logged-in pre-fill (phone/name/dob/gender + saved-dependent dropdown) drew from MOCK
    profile data whenever `loggedIn` (true in real mode after patient login) → now gated on `skipOtp`
    (= logged-in AND mock), matching the existing logged-in-skip-OTP deferral. Real mode = blank/typed.
- **Operator `frontend_3yadti_operator`:**
  - `topbar.tsx` — the always-present chrome (clinic switcher, active clinic name, user name, role badge)
    rendered from mock constants unconditionally; on a real clinic slug `active` fell back to `MEMBERSHIPS[0]`
    (a mock clinic). Now a normalized view-model reads the **real session** (`loadSession().memberships` +
    `user.display_name` + `role_key`) in real mode; mock world preserved in mock mode. Invites + notifications
    have no backend yet (Flow 8) → empty in real mode (no seeded fakes), with a "No notifications" empty state.
  - `clinic-gate.tsx` — the route guard OR'd in mock slugs (`sunshine`/`palm`) for everyone; mock allowance is
    now gated to `operatorDataMode() === "mock"`, so real mode trusts the real session memberships only.
  - `clinics/page.tsx` — seeded fake pending invites for every real user; now empty in real mode.

**Approved deferrals re-confirmed (cited, NOT gaps):** funnel waitlist-position mock (`§11`/booking-funnel
deferral), operator invites/notifications/requests/subscription = later flows (`§1` + Flow 6/8/9), under-run
ahead note (`§14`). Verification: consumer `tsc`+`lint`+`build` clean (1 pre-existing unrelated warning),
operator `lint`+`build` clean. No automated browser drive available; changes are targeted conditional/prop
edits on already-accepted render paths. **Verdict: Flows 0–5 now real-mode-clean with only approved,
documented deferrals.**

## 16. Flow 6 S0 — Bookings & Schedule foundations — 2026-06-20

Migration **`0019_flow6_foundations.sql`** (additive only). Three new tenant-RLS tables:
- **`availability_exceptions`** — per-doctor, per-date override of the weekly `availability_rules`
  (`kind` = `day_off` | `custom_hours`; multiple `custom_hours` rows = split shift). CHECK enforces a
  window for `custom_hours`. Slot engine will read these on top of rules + closures (wired in S4).
- **`closures`** — clinic-wide (`branch_id` NULL) or per-branch closed date ranges (holidays); inclusive
  `[starts_on, ends_on]`, CHECK `ends_on >= starts_on`.
- **`operator_requests`** — escalation/request records (doctor over BOOKED dates → request; owner/manager
  cost + execute/decline in Flow 8). `type`/`target_kind` free text (known: availability_change, closure,
  cancel, reschedule, reassign); `status` constrained (pending|executed|declined|cancelled|stale);
  `payload`/`cost_preview` jsonb; `last_pinged_at` for the stale re-ping job.

All three: `ENABLE` + `FORCE` RLS + `<table>_tenant_isolation` policy + `app_runtime` CRUD grants (0018 pattern).

**No holds change needed:** `appointment_holds.hold_type` already carries `'operator'` (0009) and the
`ex_appointment_holds_active_range` EXCLUDE constraint already rejects an operator hold overlapping an active
patient pencil hold (CONSTANTS §8: patient pencil-hold > operator hold). Proven by a Flow 6 S0 test.

**RBAC seed (PERMISSIONS_SEED_CATALOG §1 + §8):** 9 new permissions — `appointment.create/cancel/reschedule/
reassign/bulk_cancel_day`, `hold.create_release`, `availability.manage_own_free/request/manage_any`. Grants:
owner 8 · manager 7 · reception 5 · doctor 3 (doctors never cancel/reschedule/reassign — Round 29; doctor
gets own holds + own free schedule + `availability.request` only).

**Tests:** `tests/flow6-foundations.test.ts` (13) — catalog seed + per-role grant counts, requirePermission
resolve/403/404, RLS force+policy+cross-tenant isolation on all 3 tables, the 4 new CHECK constraints, and
operator-hold precedence (reject overlap with active pencil; allow once released). Full DB suite **122/122**
on isolated Neon branch `flow6-s0-verify` (cloned from prod). Fixed one pre-existing **time-of-day-fragile**
Flow 4 test (`flow4-self-service` arrival check-in): it moved the appointment to `now()+2h`, which crosses
Cairo-local midnight when the suite runs late in the UTC evening (arrival lookup compares clinic-local dates),
producing a spurious 404. Now anchors to clinic-local **noon today** via the tenant timezone — deterministic.
Not caused by 0019 (purely additive); product code (`arrival/service.ts`) was correct.

**Deploy:** `npm run db:migrate` applied 0019 to the production branch `br-gentle-smoke-aspc684i` (direct
endpoint). Verified on prod: 3 tables, 9 permissions, 23 grants, 3 RLS policies. Live `/ready` + `/health`
green. No `railway up` for S0 — no new routes yet; the running code is unchanged. Code deploy lands with S1.

## 17. Flow 6 S1 + S2 — Bookings calendar (OPR-07) + detail & patient-touch (OPR-08) — 2026-06-20

Migration **`0020_flow6_patient_view_perms.sql`** (RBAC seed only): `patient.view` + `patient.view_phone`
(catalog §3, owner/manager/reception/doctor; doctor own-scope enforced in the service) — the bookings phone
column + profile link need them now; Flow 7 reuses the keys.

**New module `src/bookings/service.ts`** + route **`src/routes/v1/operator-bookings.ts`** (clinic-scoped, RLS).
Endpoints (note: clinic-scoped paths, not the plan's bare `/bookings/{id}` — RLS needs the tenant in the
path and the frontend always has the clinic slug):
- `GET /v1/operator/clinics/{clinic_id}/bookings` — calendar (S1): day/week window OR a name/phone `search`
  that BYPASSES the window (find-by-phone across the horizon). `appointment.view`; **doctors scoped to own**.
  Callable phone gated by `patient.view_phone` (null + `can_see_phone:false` otherwise). State/source mapped
  to the frontend enums; `dependent` = patient ∈ dependents; `reminders_off` from patient_clinic_profiles.
- `GET …/bookings/{booking_id}` — detail (OPR-08); a doctor opening a peer's booking gets 404.
- `POST …/bookings/{booking_id}/check-in` — `queue.manage` (front-desk), silent Category A → CheckedIn.
- `POST …/bookings/{booking_id}/cancel` — `appointment.cancel`; → CancelledByClinic; **one** patient-touch
  ledger row + audit (category B + cost-preview decision); enqueues a waitlist offer; **no cutoff guard
  (staff bypass)**.
- `POST …/bookings/{booking_id}/reschedule {starts_at}` — `appointment.reschedule`; frees old → Rescheduled,
  inserts new Confirmed (re-points the manage token), one patient-touch; staff bypass cutoff.
- `POST …/bookings/{booking_id}/reassign {doctor_id}` — `appointment.reassign`; validates target doctor free
  (range-conflict pre-check + EXCLUDE), same state/time, one patient-touch.
- `GET …/doctors/{doctor_id}/slots?day=&service_id=` — bookable slots for the reschedule picker.
Doctors never cancel/reschedule/reassign (no permission → 403). Each patient-touch fires EXACTLY ONE ledger
row (queued on paid tier / skipped on Free) — reuses `recordPatientMessage` + the state machine.

**Tests** `tests/flow6-bookings.test.ts` (15): list day-window + phone gating + find-by-phone + dependent
flag + doctor-own scoping; detail + doctor-peer 404; check-in (reception ok, doctor 403, silent);
cancel (staff bypass cutoff, doctor 403, one ledger + audit category B); reschedule (new id, old Rescheduled,
one ledger, doctor 403); reassign (409 when target busy, happy path → new doctor + one ledger, doctor 403);
slots reader. Full DB suite **137/137** on isolated Neon branch `flow6-s1s2-verify` (deleted).

**Deploy:** 0020 applied to prod; `railway up` deployed S1/S2 (deploy `0cf65e73` SUCCESS). Deployed E2E smoke
(register → clinic → funnel booking → list+phone → search-by-phone → detail → slots → reschedule → reassign →
check-in → cancel, all patient-touch correct) passed; smoke data cleaned (0 leftover).

**Frontend (operator):** OPR-07 + OPR-08 wired to real API behind `operatorDataMode()` (mock preserved).
`client.ts` Flow 6 fns + `OperatorBooking`/slot types; bookings page real-mode hook (fetches −7…+60d window +
real doctors, maps to the mock `Booking` shape, client filters unchanged) ; manual-booking + bulk-cancel are
**mock-only** (S3 / M-REQ not built — never a broken/faked button in real); detail drawer's four actions call
the API in real mode, reschedule uses real slots, reassign uses real doctors; `SlotPicker` gained an optional
`slots` prop; `Booking` gained optional `doctorName`/`serviceId`/`startsAt`. `eslint` + `next build` clean.
**Local real-mode verification (headless Chrome vs deployed API):** real booking renders (patient/doctor/
phone, "results across all days", Confirmed), detail drawer opens with EGP 200 — **0 NEW console errors**. The
one React #418 hydration warning is **pre-existing app-wide** (identical on untouched `/today` + `/queue` —
operator locale/digits SSR-vs-client init; standing debt, out of S1/S2 scope).

## 18. Flow 6 S3 — manual booking (OPR-07B) + operator holds — 2026-06-21

**No migration.** 0019 already seeded `appointment.create` (owner/manager/reception) +
`hold.create_release` (all four roles), and `appointment_holds` already carries
`hold_type='operator'` + the `ex_appointment_holds_active_range` EXCLUDE (CONSTANTS §8:
patient pencil-hold > operator hold). So S3 is pure service + route + frontend.

**Backend** (`src/bookings/service.ts` + `src/routes/v1/operator-bookings.ts`, clinic-scoped, RLS):
- `POST .../bookings` — **manual booking** (`appointment.create`; doctors→403). The operator
  mirror of the funnel confirm: `slotIsBookable` + per-person `patientHasOverlap` (422) +
  anti-hoarding cap (422) + `appointmentRangeConflict`/EXCLUDE so a **confirmed slot is never
  displaced** (409). Inserts `source='operator_manual'` Confirmed + ticket + price snapshot +
  state event + patient_appointment_slots + manage token. A parked `hold_id` is consumed. A
  confirmation (`booking_confirmation`, category service) is sent **only to a VERIFIED number**;
  a brand-new manual number stays UNVERIFIED (no OTP — patient absent) so nothing messages it
  (§0 noise law). Audit `booking.manual_create` (B_patient_touch when messaged else A_silent).
- `POST .../holds` — **operator hold** (`hold.create_release`): 15-min (`OPERATOR_HOLD_MINUTES`),
  `held_by_user_id`, sweeps stale overlaps, rejects a confirmed-appt overlap (409) and a
  precedence pre-check returns the right 409 message for a patient pencil ("Slot currently being
  booked by a patient.") vs another operator ("already held by another operator"); EXCLUDE is the
  final guard; enqueues the shared `holds.release-expired` job; audit `hold.create`.
- `DELETE .../holds/{hold_id}` — release; **only an `operator` hold** is releasable here (never a
  patient pencil); 404 if not found; audit `hold.release`.
- New `resolveManualBookingPatient` (patients/service.ts): `existing` (by patient id → guardian +
  already-verified phone, profile touched without clobbering marketing) / `new` (self or dependent
  on the phone, **brand-new number unverified**). `activeBookingCountForDay` exported from the funnel.

**Tests** `tests/flow6-holds.test.ts` (10): hold create + second-operator 409 + release + re-hold;
patient-pencil precedence 409; doctor may hold own slot; manual booking doctor→403; new-number not
messaged (verified_at null, 0 ledger rows); existing-verified → 1 `service` message; per-person
overlap 422; anti-hoarding 422; never-displace 409. **Full DB suite 147/147** on isolated Neon
branch `flow6-s3-verify` (`br-silent-moon-asy7tb4r`, **left alive — not auto-deleted**, like S0).

**Deploy:** `railway up` (healthcheck `/ready` passed; no migration). Deployed E2E smoke
(hold create → 409 dupe → release → re-hold/release → manual booking source=phone, unverified not
messaged → never-displace 409 → appears in list) passed; smoke + UI-drive data purged from prod
(0 leftover `f6s3-%` tenants).

**Frontend (operator)** `manual-booking-drawer.tsx` real-mode path behind `operatorDataMode()`
(mock preserved): real doctors/services/slots (service defaults so the duration-driven slot grid
renders), find-by-phone patient search (reuses `listBookings` search), real 15-min hold
(held/released via API, consumed on booking), `POST .../bookings`. The bookings page un-gates the
Manual booking button in real mode by the **actual session role**; bulk-cancel + M-REQ stay
mock-only. `client.ts` + `createManualBooking`/`createOperatorHold`/`releaseOperatorHold`.
**Bug fixed:** tenant id/role were resolved in a render-time `useMemo`, but `loadSession()` is null
during SSR/first render so it latched null → data effects never fired; moved to a post-hydration
effect. `tsc`/`eslint`/`next build` clean. **Local real-mode headless drive (vs deployed API)**:
Manual booking → doctor → real slot (٠١:٣٠) → register new number → reserve → booking **confirmed**;
**0 new console errors** (the lone React #418 is pre-existing app-wide). Commits: backend `96c4336`,
operator `de6d7f4`, umbrella `a5eda19`. **Next: S4 schedule & closures (CAT-02) — not started.**

## 19. Flow 6 S4 — schedule & closures (CAT-02) + the two-case rule — 2026-06-21

**No migration.** 0019 already seeded the perms (`availability.manage_own_free`
owner+doctor · `availability.request` doctor · `availability.manage_any`
owner+manager) and the `availability_exceptions` / `closures` /
`operator_requests` tables. S4 is pure service + route + slot-engine wiring +
frontend.

**New module `src/schedule/service.ts`** + route `src/routes/v1/operator-schedule.ts`
(clinic-scoped, RLS), mounted in `routes/v1/index.ts`. Endpoints:
- `GET .../clinics/{id}/schedule?doctor_id=` — weekly rules + upcoming exceptions
  + clinic closures + booking rules (lead 30 / cutoff 120, read-only — tuning is
  Flow 8). Gated by `appointment.view`; a **doctor is forced to her own** schedule.
- `PATCH .../clinics/{id}/availability-rules/{rule_id}` — weekly-hours edit,
  **Category A** (existing confirmed bookings keep their slots — never displaced;
  the template only governs future bookability). `manage_own_free` (own) /
  `manage_any` (any); reception 403.
- `POST .../clinics/{id}/doctors/{doctor_id}/availability-exceptions` — **the
  two-case rule**. No bookings in range → **applied** instantly & silently
  (Category A). Bookings in range → a doctor (`availability.request`) creates an
  **`operator_request`** (pending; the exception is NOT applied — owner/manager
  execute it from the Flow 8 Requests inbox), an owner/manager (`manage_any`)
  **executes**: inserts the exception(s) + cancels each affected booking with one
  patient-touch (the bulk cost popup), opted-out patients left for a manual call.
  `day_off` supports a multi-day vacation **range** (`exception_date`+`end_date`)
  → one row per date, one request/execute for the whole range. A doctor on a
  PEER's schedule → 403; reception → 403.
- `DELETE .../clinics/{id}/availability-exceptions/{exception_id}` — re-opens the
  date (no patient-touch).
- `POST .../clinics/{id}/closures` — **owner/manager only** (`manage_any`; no
  doctor request path). Clinic-wide (branch null) or per-branch; bulk-cancels
  affected bookings across ALL doctors in range. `DELETE .../closures/{id}` re-opens.

**Slot engine wired** (`booking/slots.ts` `listDoctorSlots` + `booking/service.ts`
`slotIsBookable`): the working window for a date is the weekly rule UNLESS a
`day_off`/closure removes it or a `custom_hours` exception replaces it — so a
blocked date / holiday offers **no slots** to the patient funnel or the operator.
Exported `cancelAppointmentInTx` from `bookings/service.ts` as the shared
bulk-cancel primitive (reuses the S2 single-cancel machinery: transition →
CancelledByClinic, one patient-touch ledger row, audit category B, waitlist offer).

**Tests** `tests/flow6-schedule.test.ts` (12): schedule read + doctor own-scope;
weekly PATCH (owner ok / doctor own ok / reception 403); CASE 1 free-date instant;
slot-engine removal + re-open; CASE 2 doctor → request (booking untouched, no
exception applied); CASE 2 owner → execute (exception applied + booking cancelled +
1 message); doctor-peer + reception 403; closure execute across doctors + opt-out
manual split; reception/doctor closure 403; manager free-date closure applied;
multi-day range (one exception row per date, both dates blocked). **Full DB suite
159/159** on isolated Neon branch `flow6-s4-verify` (`br-square-dust-as0f9rzz`).

**Deploy:** `railway up` (no migration; `/ready` passed). Deployed E2E smoke
(schedule read → weekly PATCH → manual booking → owner execute day_off over the
booked date → booking cancelled + slots gone → closure on a free date → schedule
reflects both) passed.

**Frontend (operator)** `app/(app)/[clinic]/schedule/page.tsx` real-mode path
behind `operatorDataMode()` (mock preserved): RealSchedule renders real weekly
hours / upcoming exceptions / closures / booking rules; the vacation-block action
calls the exception API and the page chooses the affordance by the **real session
role** (doctor "Save → request" · owner/manager "Execute over bookings" · free
date instant block) with the backend authoritative on applied/requested/executed;
closures owner/manager only; a real per-rule weekly-hours editor PATCHes changed
rules. Token/tenant/role resolve in a post-hydration effect (the S3 SSR-null
lesson). `client.ts` gains the S4 fns + types. `tsc`/`eslint`/`next build` clean.
**Local real-mode headless drive (vs deployed API):** schedule loads → EXECUTE
over a booked date through the UI → booking **cancelled** (API-verified) → INSTANT
block on a free date → CLOSURE; **0 new console errors** (the lone React #418 is
pre-existing app-wide). All `f6s4-%` prod smoke/UI data purged (0 leftover).
Commits: backend `bb2d5db`, operator `d9030f3`. **Flow 6 is COMPLETE (S0–S4).**

---

## §20 — Flow 7 · S1: foundations + patient roster/detail (read)

**Scope:** the operator patient directory — `GET /operator/clinics/{id}/patients`
(roster: search by name OR phone digits, doctor own-scope, phone gated by
`patient.view_phone`, anonymised shells) and `GET .../patients/{patient_id}`
(detail HUB: visit history with **price snapshots**, dependents, upcoming, internal
notes, patient-facing instructions, plus a `can.*` affordance map). Read-only;
the write pens land in S2/S3.

**Migration `0021_flow7_foundations`** (additive): two new tenant-RLS tables —
`patient_notes` (internal clinic memory, ALL staff incl. own-doctor write, the
patient NEVER sees them; append-only list) and `patient_instructions` (the ONE
doctor/owner-written, patient-VISIBLE field; one current row per (tenant,patient),
upserted). RLS tenant-isolation policies + `app_runtime` grants. Seeds the
remaining Flow-7 perms (PERMISSIONS_SEED_CATALOG §3): `patient.edit`,
`patient.change_phone`, `patient.notes.view`, `patient.notes.add`,
`patient.instructions.write`, `patient.erase`, `waitlist.manage` — grants
owner 7 / manager 6 / reception 6 / doctor 3 (instructions = owner + own-doctor
only; notes = all roles; edit/phone/erase/waitlist = O/M/R, never doctor).
`patient.view`/`patient.view_phone` already seeded (0020). Applied to **prod**
(verified 2 tables + 7 perms + 22 grants + 2 RLS policies).

**New code:** `src/patients/operator.ts` (`listPatients` + `getPatient`; doctor
"own patient" = has an appointment under her at this clinic; visits = Seen count,
no-shows = NoShow, last_visit = max Seen; flags optin/reminders_off/unverified/
anonymized — anonymized = `patient_clinic_profiles.erased_at` set OR global
`is_anonymized`; anonymous shells hide name+phone) + route `operator-patients.ts`
mounted in `routes/v1/index.ts`. Tests `tests/flow7-patients.test.ts` (9).

**Verify:** full DB suite **161 passed (21 files)** on isolated Neon branch
`flow7-s1-verify` (`br-dark-wind-asgsqmjk`) — the lone excluded file is
`flow5-walkin` (pre-existing time-of-day-fragile seed: a fixed 09:00 appointment
overlaps a `now()` appointment for the same doctor when Cairo wall-clock ∈
~08:30–09:30; the run was at 08:56 Cairo. Unrelated to Flow 7's additive changes;
not modified, scope discipline). Deploy: `railway up` (`/ready` passed). Deployed
E2E smoke via **real OTP login** (dev 123456 → live-signed operator JWT, the
robust path — opaque-token smokes never exercised JWT verify) — list/detail/search
all assert green, data cleaned.

**Frontend (operator):** `patients/page.tsx` + `patients/[id]/page.tsx` real-mode
paths behind `operatorDataMode()` (mock preserved): `RealPatientsList` (real
roster, backend search) + read-only `RealPatientHub` (identity, at-this-clinic,
instructions, internal notes, visit history with price). `client.ts` gains
`getPatients`/`getPatientDetail` + types. Session/token/tenant resolve in a
post-hydration effect. `tsc`/`eslint`/`next build` clean. **Bug caught + fixed in
the real-mode drive:** the detail HUB crashed with "Invalid time value" — `formatDay`
expects a date-only string (`new Date(\`${iso}T12:00:00Z\`)`) but real data passes
full ISO timestamps; fixed by slicing `.slice(0,10)` before `formatDay`. Headless
drive (vs deployed API) PASS: list + detail render real patient/visits/instructions/
note/price; **0 new console errors** (lone React #418 pre-existing). All `f7s1-%`
prod smoke/drive data purged (0 leftover).

---

## §21 — Flow 7 · S2: patient mutations (edit / notes / instructions)

**Scope (NO migration — reuses 0021):** the three patient-detail write pens.
- `PATCH /operator/clinics/{id}/patients/{patient_id}` — **fix name/details, silent
  Category A** (journeys §P1.18). `patient.edit` is O/M/R, so a doctor 403s at the
  gate. Updates the GLOBAL `patients` row (the person's real name). No patient
  message. Audit `patient.edit` `{category: A_silent}`.
- `POST .../patients/{patient_id}/notes` — internal clinic note. `patient.notes.add`
  held by ALL roles; a doctor is own-scoped (peer patient → 404). Patient NEVER
  sees it. Audit `patient.note.add`.
- `POST .../patients/{patient_id}/instructions` — the patient-facing pen. OWNER or
  own-DOCTOR only (manager/reception 403); single current row per (tenant,patient),
  upserted. Patient-VISIBLE but no push. Audit `patient.instructions.write`.

**Code:** `updatePatientDetails` / `addPatientNote` / `setPatientInstructions` in
`src/patients/operator.ts` + 3 routes in `operator-patients.ts`. Tests
`tests/flow7-mutations.test.ts` (11). **Full DB suite 180 passed (23 files)** on
isolated Neon branch `flow7-s1-verify` — flow5-walkin now GREEN (was the
time-of-day flake, run was past ~09:30 Cairo, confirming the diagnosis). Deploy:
`railway up` (no migration; `/ready` passed). Deployed smoke (real OTP login →
PATCH name + POST note + POST instructions → re-GET asserts) green, cleaned.

**Frontend (operator):** `RealPatientHub` gains the write affordances gated by
`detail.can.*`: edit-details (reuses `EditPatientDrawer` → PATCH), add-note input
(O/M/R/own-doctor), instructions inline editor (owner/own-doctor) — each refetches
on success with a toast. `client.ts` gains `updatePatient`/`addPatientNote`/
`setPatientInstructions`. `tsc`/`eslint`/`next build` clean. Headless real-mode
drive (vs deployed API) PASS: add-note + edit-instructions **through the UI** both
round-trip and persist; **0 new console errors** (lone React #418 pre-existing).
All `f7s2-%` prod data purged (0 leftover).

---

## §22 — Flow 7 · S3: operator-assisted phone change + erasure (two-step OTP)

**Scope (NO migration — reuses 0021):** the two patient-identity sub-flows, both
**two-step OTP** (operator triggers → PATIENT reads the code back → operator enters;
no session is minted for the patient). `patient.change_phone` / `patient.erase` are
O/M/R only, so a doctor 403s at the gate (no own-scope branch).
- **Phone change (§P3.7, M-PHONE) — Category B.** `POST .../phone-change/otp` fires
  an OTP to the **NEW** number; pre-checks reject the patient's current number (422
  `same_number`) and a number already held by **another** patient/user (409
  `conflict` → "contact support"; merging humans is a support job). `POST
  .../phone-change` verifies the code, swaps the primary `patient_phones` row, and —
  if the patient has a linked account (`patients.primary_user_id`) — keeps the
  primary `user_phones` row in sync so the patient can still log in. Re-checks the
  conflict at confirm. Audit `patient.change_phone {category: B_patient_touch}`.
- **Erasure (§P6.17, M-ERASE-OP) — Category C.** Per-clinic **anonymize-in-place**:
  `POST .../erasure-requests/otp` first **blocks on a future active booking**
  (`Confirmed|Reminded|AwaitingConfirm|CheckedIn` with `starts_at > now()` → 409
  "cancel first, erase after"), then fires an OTP to the patient's **OWN** number.
  `POST .../erasure-requests` verifies the code **belongs to the patient's own
  number** (else 401 — a stray challenge can't erase), re-checks the future-booking
  race, then sets `patient_clinic_profiles.erased_at`, kills reminders + marketing,
  and records a `patient_erasure_requests` row (`scope: clinic`, `completed`).
  Bookings stay as anonymous shells (history kept; roster/detail render "Erased
  patient"). Audit `patient.erase {category: C_destructive, patient_confirmed: true}`.

**New code:** `src/patients/operator-identity.ts` (the 4 service fns + helpers
`primaryPatientPhone` / `patientPrimaryUserId` / `phoneTakenByOther` /
`assertNoFutureBooking`) + 4 routes in `operator-patients.ts` (route handlers
normalize phone→E.164 / OTP code and 422 on invalid). New exported
`verifyOperatorOtpChallenge(db, env, challengeId, code)` in `src/auth/service.ts` —
verifies+consumes a `patient_login` OTP and returns its phone, **without** issuing a
session (the operator stays the actor). Tests `tests/flow7-identity.test.ts` (8):
phone-change success + `user_phones` sync, 409 taken, 422 same-number, 403 doctor;
erasure 409 future-block, 403 doctor, 401 wrong-number code, success
anonymize + audit.

**Verify:** flow7 suite (3 files) **29 passed** on isolated Neon branch
`flow7-s1-verify` (`br-dark-wind-asgsqmjk`, **unpooled** endpoint — the pooler
rejects the `role` startup param). Full suite **188 passed (24 files)**: a single
5s-timeout pass flagged 19 latency flakes on the heavy booking/patient files
(`flow4-self-service`, `booking-funnel`, `flow6-holds`) over the remote branch — all
**34 green** on a 40s-timeout re-run; none touch the S3 surface. `tsc`/`build` clean.
Deploy: `railway up` (no migration; deployed pre-checkpoint). Deployed E2E smoke
(real OTP login → phone-change otp+confirm → erasure otp+confirm → re-GET asserts):
`pc_new_phone` + `detail_phone` = new number, `er_body.erased=true`, `detail_flags`
include `anonymized`, `detail_name="Erased patient"` → **S3 SMOKE OK**, cleaned.

**Frontend (operator):** `RealPatientHub` gains **Change phone** + **Erasure**
buttons (gated by `detail.can.change_phone` / `.erase`, hidden when anonymized)
opening two-step OTP modals `RealChangePhoneModal` / `RealEraseModal` (new-phone →
"Send code" → code → "Confirm"; erasure shows the future-booking block inline and
needs the consent code). `client.ts` gains
`requestPatientPhoneChangeOtp`/`confirmPatientPhoneChange`/`requestPatientErasureOtp`/
`confirmPatientErasure`. `tsc`/`eslint`/`next build` clean. Headless real-mode drive
(operator :3001 vs **deployed** API) PASS: phone-change **through the UI** lands the
new number in the HUB header, then erasure **through the UI** flips the name to
"Erased patient"; **0 new console errors** (lone React #418 pre-existing). All
`f7s3-%` prod data purged (0 leftover).

---

## §23 — Flow 7 · S4: operator waitlist management (PTS-03, Pro+)

**Scope:** the operator waiting list. Staff only **add** (a caller, by phone, at the
FIFO END) and **remove** (a still-waiting entry). The refill is **100% system-driven**
(`src/waitlist/offer.ts` already fires the 30-min offer to #1 when a slot frees and
rolls forward) — there is **NO manual offer trigger** here, and no one can jump the
line; a confirmed booking is never displaced. `waitlist.manage` is O/M/R (doctors
403); the feature is gated to Pro+ (402 otherwise). Add + remove are patient-touch
**Category A** (silent — no message, no credit).

- `GET /operator/clinics/{id}/waitlist?doctor_id=&date=` — FIFO list for a doctor on
  a day (default = clinic-local today). 1-based `position` among live (active|offered)
  entries; each offered entry carries its live offer's `offer_expires_at` ("N min
  left"); `source` = `patient_online` | `operator_phone` (the channel label).
- `POST .../waitlist` — add by phone to the END. Resolves/registers the patient on
  the phone via `resolveManualBookingPatient(kind:"new")` (a brand-new number stays
  UNVERIFIED per the §0 noise law); the partial unique
  `uq_waitlist_entries_one_active` → **409** (one active per person per doctor+day);
  Pro+ gate → **402**. Audit `waitlist.add {category: A_silent, source: operator_phone}`.
- `DELETE .../waitlist/{entry_id}` — remove a `'active'` entry (→ `'removed'`,
  `left_at`). A live offer (`'offered'`) **blocks removal → 409** (the offer owns it);
  unknown/terminal → 404. Never touches appointments. Audit `waitlist.remove`.

**Migration `0022_waitlist_source`** (additive, applied to **prod** — `source` column
present, default `'patient_online'`): one `ALTER TABLE waitlist_entries ADD COLUMN IF
NOT EXISTS source text NOT NULL DEFAULT 'patient_online'`. Table-level grants + the
0009 tenant_isolation RLS policy already cover the new column.

**New code:** `src/waitlist/operator.ts` (`listWaitlist` / `addToWaitlist` /
`removeFromWaitlist` + helpers; the `cause`-walking `isUniqueViolation`/`pgErrorCode`
so drizzle's wrapped 23505 surfaces) + `src/routes/v1/operator-waitlist.ts` (3 routes)
mounted in `routes/v1/index.ts`. Tests `tests/flow7-waitlist.test.ts` (8): FIFO list +
positions + offer expiry, add-to-end + source + audit, one-active 409, Pro+ 402,
doctor 403 (add+list), remove active + audit, remove-mid-offer 409, unknown 404.

**Verify:** flow7-waitlist **8 passed**; full suite **196 passed (25 files)** on
isolated Neon branch `flow7-s1-verify` (unpooled; 40s timeout to ride out remote
latency). `tsc`/`build` clean. Deploy: migrate prod (`db:migrate`) then `railway up`
(`/ready` 200). Deployed E2E smoke (real OTP login → list/add/dup-409/remove/
offered-409/unknown-404 over the live API): `list0_offered`, `add_position=2`,
`added_source=operator_phone`, `dup_status=409`, `remove_status=200`,
`remove_offered_status=409`, `remove_unknown_status=404` → **S4 SMOKE OK**, cleaned.

**Frontend (operator):** `waitlist/page.tsx` real-mode `RealWaitlist` behind
`operatorDataMode()` (mock preserved): doctor picker from `listOperatorDoctors`, FIFO
list with server positions + offer countdown, add-by-phone modal (POST; 402/409
mapped to calm copy), per-row remove (DELETE; mid-offer 409 mapped), the system-refill
contract banner. `client.ts` gains `getOperatorWaitlist`/`addToOperatorWaitlist`/
`removeFromOperatorWaitlist` + `OperatorWaitlistEntry`. `tsc`/`eslint`/`next build`
clean (offer countdown reads a `loadedAt` snapshot, not `Date.now()` in render, per the
`react-hooks/purity` rule). Headless real-mode drive (operator :3001 vs **deployed**
API) PASS: the seeded FIFO list renders, add-by-phone lands the caller at the END
(`[Waiter One, Waiter Two, S4 Caller]`), remove drops a waiting entry; **0 new console
errors**. All `f7s4-%` prod data purged (0 leftover).

**Flow 7 status:** all four slices (S1 roster/detail · S2 edit/notes/instructions ·
S3 phone-change/erasure · S4 waitlist) are built, deployed, and verified end-to-end.
