# Backend Checkpoint

Last updated: 2026-06-18

## 1. Current Goal

Flow 1 operator authentication and clinic onboarding is implemented, deployed, and integrated with the operator frontend. Flow 2 Public Discovery Pages is implemented, deployed, and integrated with the consumer frontend. Before starting Flow 3, we corrected the core specialty business rule so clinic specialties are derived from active doctors/services instead of manual clinic profile selections.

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

- Backend repo: `000bb86` - `feat: add public discovery flow`
- Consumer frontend repo: `9a15422` - `feat: integrate public discovery pages`
- Umbrella repo pointer update: `1f3c095` - `chore: update flow 2 public discovery pointers`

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

- `tests/operator-onboarding.test.ts`
- `tests/public-discovery.test.ts`

Backend docs:

- `docs/00_IMPLEMENTATION_PLAN.md`
- `docs/03_FLOW_ENDPOINTS.md`
- `docs/04_SCREEN_ACCEPTANCE_CRITERIA.md`

Operator frontend onboarding:

- `app/(auth)/onboarding/page.tsx`
- `lib/api/client.ts`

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

## 7. Validation Done

Backend:

- `npm run typecheck` passed locally.
- `railway run --service api npm run db:migrate` applied migrations through `0008_doctor_derived_specialties.sql`.
- `railway run --service api npx vitest run tests/operator-onboarding.test.ts tests/public-discovery.test.ts` passed: 2 test files, 8 tests.
- `railway run --service api npm test` passed: 7 test files, 21 tests.
- `npm run build` passed locally.
- Railway deployment `d53593d5-add6-4697-bfe4-60f70ca9897f` succeeded.
- Live `/ready` returned `status: ready`.
- Live `/openapi.json` includes public discovery endpoints and doctor specialty fields.

Frontend:

- `npm run lint` passed.
- `npm run build` passed.
- Local app responded at `http://localhost:3000`.
- Browser smoke test confirmed onboarding and public pages render with no console errors.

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

Next implementation step after this correction is tested, committed, pushed, migrated, and deployed:

```text
Flow 3 - Patient Booking Funnel
```

Start Flow 3 only after this specialty-source correction is committed, pushed, deployed, and the live public clinic smoke check confirms doctor-derived specialty filters.
