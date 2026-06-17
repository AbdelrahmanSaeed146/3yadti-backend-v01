# Backend Checkpoint

Last updated: 2026-06-17

## 1. Current Goal

Flow 1 operator authentication and clinic onboarding is implemented, deployed, and integrated with the operator frontend. Before starting Flow 2 Public Discovery Pages, we corrected the business model around multi-specialty clinics, doctors, branches, memberships, and branch-aware availability.

This checkpoint is the handover state for continuing backend implementation without re-discovering the context.

## 2. Business Model We Agreed On

- One user can belong to many clinics through memberships.
- One clinic can have many members.
- One clinic can have many branches.
- One clinic can have many doctors.
- One clinic can have many specialties.
- One doctor can own one or more clinics.
- One doctor can also be invited to work in other clinics.
- A doctor can have different roles in different clinics.
- A doctor can work in one or more branches inside a clinic.
- Availability must be branch-aware.
- Public specialties should be derived from active doctors/services, not only from a manual clinic field.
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

- Backend repo: `c34d041` - `feat: support multi-specialty onboarding`
- Operator frontend repo: `78030ff` - `feat: support multi-specialty onboarding`
- Umbrella repo pointer update: `7f58107` - `chore: update multi-specialty flow pointers`

## 4. What Is Being Changed Now

The active correction replaced the shallow single-specialty model with a normalized specialty model that respects the agreed clinic/doctor/branch/membership business model.

Implemented changes:

- Added/supports `specialties`.
- Added/supports `clinic_specialties`.
- Added/supports `doctor_specialties`.
- Added doctor primary specialty via `doctors.primary_specialty_id`.
- Updated clinic creation/profile APIs to accept `specialty_slugs[]`.
- Updated clinic onboarding to support multiple clinic specialties.
- Updated doctor creation/onboarding to support each doctor's primary specialty and specialty list.
- Kept branch-aware availability intact through `availability_rules.branch_id`.
- Kept old single `specialty` response fields as compatibility shims while adding the correct `specialties[]` and `primary_specialty` fields.

## 5. Files / Areas Modified

Backend database and migrations:

- `migrations/0006_multi_specialty_model.sql`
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
- Public discovery pages are not implemented yet; they are the next major flow.
- Generated OpenAPI client is still not in use by the frontend. The current integration uses a small handwritten client and must eventually be replaced by generated client output to reduce drift.

## 7. Validation Done

Backend:

- `npm run typecheck` passed locally.
- `railway run --service api npm run db:migrate` applied migration `0006_multi_specialty_model.sql`.
- `railway run --service api npm test` passed: 6 test files, 15 tests.
- `npm run build` passed locally.
- Railway deployment `d53593d5-add6-4697-bfe4-60f70ca9897f` succeeded.
- Live `/ready` returned `status: ready`.
- Live `/openapi.json` includes `specialty_slugs`, `primary_specialty_slug`, and `specialties`.

Frontend:

- `npm run lint` passed.
- `npm run build` passed.
- Local app responded at `http://localhost:3000`.
- Browser smoke test confirmed onboarding renders multi-specialty clinic chips with no console errors.

Live multi-specialty scenario tested:

- Registered a fresh operator via dev OTP.
- Created a clinic with multiple specialties.
- Updated clinic profile with `dermatology`, `dentistry`, and `pediatrics`.
- Created a doctor with primary specialty `dentistry` and additional specialty `orthopedics`.
- Created branch, service, doctor-service mapping, and branch-aware availability.
- Completed onboarding successfully.

## 8. Next Step

Next implementation step:

```text
Flow 2 - Public Discovery Pages
```

Start Flow 2 only after confirming the multi-specialty/business model fix is complete, tested, committed, and pushed. Flow 2 should use the normalized specialty model and derive public clinic specialty filters from active doctors/services rather than relying only on manual clinic profile specialty selections.
