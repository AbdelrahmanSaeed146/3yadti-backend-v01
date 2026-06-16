# Roles and Permissions

Status: MVP backend authorization contract.
Rule: check atomic permissions in code; never check role names for behavior.

## Clinic Roles

| Role | Scope | Summary |
| --- | --- | --- |
| `owner` | all | Full control of clinic, team, money, data export, settings, reports, and operations. |
| `manager` | all except owner-only criticals | Operational sub-owner with settings and bulk patient-touch powers, but no team management, hot billing actions, or export. |
| `reception` | front desk | Check-ins, walk-ins, queue, holds, waiting list, and single booking changes with cost shown first. |
| `doctor` | own | Own live session, own patients, own schedule free-time edits, notes, instructions, and own delay broadcast. |

## Backend Authorization Rules

- Authenticated operator routes require a valid operator session and active clinic membership.
- Patient routes require either a manage/waitlist token or patient session, depending on route.
- Public routes return only public-safe data and never include internal IDs unless needed for the next public flow token.
- Tenant middleware must set `app.tenant_id` before tenant-owned database access.
- A row hidden by tenant isolation is `404`.
- A known row with insufficient permission is `403`.
- Suspended tenants allow GET reads but mutations return `403`.
- Archived tenants are unlisted and cannot mutate.
- All privileged denials use the shared error envelope.

## Permission Matrix

Legend: `all` means unrestricted inside the active tenant. `own` means only resources assigned to the doctor or owned by the actor.

| Permission | Owner | Manager | Reception | Doctor |
| --- | --- | --- | --- | --- |
| `appointment.view` | all | all | all | own |
| `appointment.create` | all | all | all | - |
| `appointment.cancel` | all | all | all | - |
| `appointment.reschedule` | all | all | all | - |
| `appointment.reassign` | all | all | all | - |
| `appointment.mark_no_show` | all | all | all | own |
| `appointment.bulk_cancel_day` | all | all | - | - |
| `session.start_close` | all | all | - | own |
| `session.force_close` | all | all | - | - |
| `queue.manage` | all | all | all | - |
| `queue.call_next` | all | - | - | own |
| `queue.mark_seen` | all | - | - | own |
| `walkin.add` | all | all | all | - |
| `walkin.skip_otp` | all | all | all | - |
| `hold.create_release` | all | all | all | own |
| `delay.broadcast` | all | all | all | own |
| `patient.view` | all | all | all | own |
| `patient.view_phone` | all | all | all | own |
| `patient.edit` | all | all | all | - |
| `patient.change_phone` | all | all | all | - |
| `patient.notes.view` | all | all | all | all |
| `patient.notes.add` | all | all | all | all |
| `patient.instructions.write` | all | - | - | own |
| `patient.export` | all | - | - | - |
| `patient.erase` | all | all | all | - |
| `waitlist.manage` | all | all | all | - |
| `service.view` | all | all | all | all |
| `service.manage` | all | all | - | - |
| `doctor_service.manage` | all | all | - | - |
| `team.view` | all | all | - | - |
| `team.manage` | all | - | - | - |
| `billing.view` | all | all | - | - |
| `billing.manage` | all | - | - | - |
| `offers.view` | all | all | - | - |
| `data.export_clinic` | all | - | - | - |
| `clinic.settings.manage` | all | all | - | - |
| `branch.manage` | all | all | - | - |
| `availability.manage_own_free` | all | - | - | all |
| `availability.request` | - | executes | - | requests |
| `availability.manage_any` | all | all | - | - |
| `reports.view` | all | all | - | - |
| `reports.export` | all | all | - | - |
| `audit.view_full` | all | - | - | - |
| `audit.view_today` | all | all | all | own |
| `support.ticket.create` | all | all | all | all |

## Dependency Rules

- `appointment.cancel`, `appointment.reschedule`, `appointment.reassign` require `appointment.view`.
- `patient.export` requires `patient.view_phone`.
- `patient.change_phone` requires `patient.view_phone`.
- `reports.export` requires `reports.view`.
- `walkin.skip_otp` requires `walkin.add`.
- Every `*.manage` permission requires its matching `*.view` permission when a matching view permission exists.
- A user cannot grant a role or permission stronger than their own.

## Patient-Touch Categories

Every operator state change that touches a patient must be classified:

| Category | Meaning | Backend behavior |
| --- | --- | --- |
| A SAFE-silent | Silent data correction or internal change | Mutate, audit when important, no patient message. |
| B ALERT-modal | Patient is affected and may need notice | Require patient-touch modal payload, cost preview, notification choice, audit. |
| C PREVENT | Unsafe until prerequisite is resolved | Return `409` or `422` with reason and next action. |
| D SYSTEM-excepted | Automated system behavior | No human button; job/audit/ledger records the action. |

Examples:
- Patient name typo fix is category A.
- Cancel/reschedule/reassign booking is category B.
- Erasure with future booking is category C.
- Waitlist FIFO offer after freed slot is category D.

## Paid Message Rules

- OTP is always free and weight `0`.
- Automated WhatsApp is the paywall.
- Free package still has self-booking, OTP, queue, and manual copy/share flows.
- Single paid patient-touch actions can be run by owner, manager, or reception when the permission allows it.
- Bulk paid actions are owner/manager only.
- Doctor has one paid exception: own delay broadcast.
- Credit cost is previewed before any paid patient-touch mutation.
- Failed WhatsApp attempts still charge credits because provider attempts cost money.
- At credit floor, paid sends block, but booking, OTP, manage links, and queue continue.

## Hot Actions

Owner-only and fresh OTP every time:

- `delete_clinic`
- `transfer_ownership`
- `archive_clinic`
- `cancel_subscription`
- `toggle_auto_pay`

Backend requirements:
- Create `hot_action_challenges` with action, actor, tenant, and expiry.
- Verify fresh OTP before mutation.
- Audit before and after action.
- Return a clear consequence summary to the UI.

## Tier Gates

Package state affects availability but does not replace RBAC.

| Feature | Gate |
| --- | --- |
| Online self-booking | every tier |
| OTP | every tier, non-toggleable |
| Automated WhatsApp | paid tiers |
| Waitlist | Pro+ |
| Multi-branch | Premium |
| Reports | Pro+ |
| Cross-branch comparison | Premium or later demand-driven slice |
| Marketing send machinery | deferred |
| Recurring patients | deferred |
| Lobby TV | deferred |

Effective feature state resolves in this order:
1. Global kill-switch.
2. Business-type availability.
3. Tier gate.
4. Tenant override.
5. Client toggle.

## Audit Requirements

Always audit:
- Login recovery and phone changes.
- Team invites, membership changes, and role changes.
- Booking cancel/reschedule/reassign.
- Walk-in skip OTP.
- Queue start, close, force close, call next, seen, no-show.
- Delay broadcasts.
- Patient notes/instructions writes.
- Patient erasure.
- Service hide/delete and doctor-service mapping changes.
- Schedule changes and closures.
- Billing changes, hot actions, promo redemption.
- Reports export and full data export.
- Permission denials for sensitive actions when useful for support.

