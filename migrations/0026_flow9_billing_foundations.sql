-- Flow 9 S1 — Billing / Credits foundations.
--
-- Three new tenant-RLS tables that turn the entitlements-catalog-as-code into a
-- real, per-clinic billing + credit accounting substrate:
--
--   subscriptions   — one row per tenant: the lifecycle state (active tier,
--                     billing period window, auto-pay, grace, scheduled
--                     downgrade, cancel). S1 only READS it (renews-on, auto-pay,
--                     status); the upgrade/downgrade/cancel/auto-pay mutations
--                     land in S2. `tenants.package_key` stays the denormalized
--                     active tier the entitlements resolver already reads.
--   credit_accounts — one row per tenant: the credit wallet. `balance_credits`
--                     is the live balance (debited on every paid simulated
--                     send); `monthly_allowance` is the tier's monthly grant;
--                     `floor_credits` is the −25% overdraft floor (a negative
--                     number). Balance is kept transactionally and mirrored by
--                     the append-only ledger below.
--   credit_ledger   — append-only audit trail of every balance movement
--                     (monthly grant/reset, paid send debit, future upgrade
--                     grant / recharge / adjustment). `balance_after` snapshots
--                     the running balance so the ledger reconciles standalone.
--
-- Credit weights (CONSTANTS_AND_ENUMS §3 / BRD §12.1): OTP 0 (never debits),
-- utility/reminder 1, marketing 15. Monthly allowances per tier (BRD §12.1):
-- Free 0 · Starter 600 · Pro 2500 · Premium 8000. The catalog-as-code
-- (src/billing/entitlements.ts) stays the source of truth for NEW accounts and
-- keeps each account's allowance synced on access; the backfill CASE below is a
-- one-time seed so existing clinics get a correct wallet immediately.
--
-- SIMULATED in this build (per the agreed pre-prod hardening deferral): real
-- card charging and real WhatsApp sends. The credit ACCOUNTING (grant + debit +
-- balance + floor + ledger) is real. Floor *enforcement* (blocking paid sends
-- past the floor) is NOT wired in S1 — sends still simulate; the balance simply
-- records the spend, including past the floor.
--
-- RBAC (PERMISSIONS_SEED_CATALOG §7/§9): seeds the whole Flow 9 permission set
-- up front (billing / reports / audit / export / offers) so the compute-only
-- slices (reports, audit) need no perms-only migration of their own.

-- ============================================================
-- Tables
-- ============================================================

CREATE TABLE IF NOT EXISTS subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  package_key text NOT NULL DEFAULT 'free',
  status text NOT NULL DEFAULT 'active',           -- active | grace | canceled | past_due
  period_start_at timestamptz NOT NULL DEFAULT now(),
  period_end_at timestamptz NOT NULL DEFAULT (now() + interval '1 month'),
  auto_pay boolean NOT NULL DEFAULT true,
  grace_expires_at timestamptz,
  scheduled_downgrade_to text,                     -- set by a pending downgrade (S2)
  canceled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_subscriptions_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT uq_subscriptions_tenant UNIQUE (tenant_id),
  CONSTRAINT ck_subscriptions_status CHECK (status IN ('active', 'grace', 'canceled', 'past_due'))
);

CREATE TABLE IF NOT EXISTS credit_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  balance_credits integer NOT NULL DEFAULT 0,
  monthly_allowance integer NOT NULL DEFAULT 0,
  floor_credits integer NOT NULL DEFAULT 0,        -- −25% overdraft floor (≤ 0)
  period_anchor timestamptz NOT NULL DEFAULT now(),-- start of the current monthly credit cycle
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_credit_accounts_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT uq_credit_accounts_tenant UNIQUE (tenant_id)
);

CREATE TABLE IF NOT EXISTS credit_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  delta integer NOT NULL,                          -- + grant/reset/recharge, − send debit
  balance_after integer NOT NULL,
  reason text NOT NULL,                            -- grant | monthly_reset | send_debit | upgrade_grant | recharge | adjustment
  notification_message_id uuid,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_credit_ledger_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_credit_ledger_message FOREIGN KEY (notification_message_id) REFERENCES notification_messages (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_credit_ledger_tenant_created ON credit_ledger (tenant_id, created_at DESC);

-- ============================================================
-- Row-Level Security
-- ============================================================

ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE credit_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE credit_ledger ENABLE ROW LEVEL SECURITY;

ALTER TABLE subscriptions FORCE ROW LEVEL SECURITY;
ALTER TABLE credit_accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE credit_ledger FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'subscriptions', 'credit_accounts', 'credit_ledger'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', tbl || '_tenant_isolation', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (tenant_id::text = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id::text = current_setting(''app.tenant_id'', true))',
      tbl || '_tenant_isolation', tbl
    );
  END LOOP;
END $$;

-- ============================================================
-- Runtime role grants (app_runtime is non-superuser)
-- ============================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON subscriptions TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON credit_accounts TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON credit_ledger TO app_runtime;
  END IF;
END $$;

-- ============================================================
-- Backfill: every existing tenant gets a subscription + a credit wallet seeded
-- to its current tier, plus one opening grant ledger row. Idempotent (skips
-- tenants that already have a row), so re-running the migration is safe.
-- ============================================================

INSERT INTO subscriptions (tenant_id, package_key, status, period_start_at, period_end_at, auto_pay)
SELECT t.id, t.package_key, 'active', now(), now() + interval '1 month', true
FROM tenants t
WHERE NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.tenant_id = t.id);

INSERT INTO credit_accounts (tenant_id, balance_credits, monthly_allowance, floor_credits, period_anchor)
SELECT
  t.id,
  alloc.allowance,
  alloc.allowance,
  -ceil(alloc.allowance * 0.25)::int,
  now()
FROM tenants t
CROSS JOIN LATERAL (
  SELECT (CASE t.package_key
            WHEN 'starter' THEN 600
            WHEN 'pro'     THEN 2500
            WHEN 'premium' THEN 8000
            ELSE 0
          END) AS allowance
) alloc
WHERE NOT EXISTS (SELECT 1 FROM credit_accounts c WHERE c.tenant_id = t.id);

-- Opening grant ledger row mirroring each freshly-seeded wallet's balance.
INSERT INTO credit_ledger (tenant_id, delta, balance_after, reason, metadata)
SELECT c.tenant_id, c.balance_credits, c.balance_credits, 'grant', jsonb_build_object('seed', true)
FROM credit_accounts c
WHERE NOT EXISTS (SELECT 1 FROM credit_ledger l WHERE l.tenant_id = c.tenant_id);

-- ============================================================
-- RBAC permission catalog seed — the full Flow 9 set (PERMISSIONS_SEED_CATALOG
-- §7 billing/offers/export, §9 reports/audit). Roles: owner (O), manager (S),
-- reception (R), doctor (D). "own/today" scopes are enforced in the service
-- layer; the catalog only answers "may this role".
-- ============================================================

INSERT INTO permissions (key, description)
VALUES
  ('billing.view',       'View the subscription panel — tier, credit balance, billing period'),
  ('billing.manage',     'Change subscription (upgrade/downgrade/cancel/auto-pay) and redeem promo codes — owner only'),
  ('offers.view',        'View the offers wallet'),
  ('reports.view',       'View clinic reports (Pro+)'),
  ('reports.export',     'Export reports to CSV (Pro+)'),
  ('audit.view_full',    'View the full 24-month audit log — owner only'),
  ('audit.view_today',   'View today''s audit entries (doctor sees own only)'),
  ('data.export_clinic', 'Export the full clinic data archive — owner only, OTP-gated')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, permission_key)
VALUES
  -- Billing: view = owner + manager; manage (mutations + promo) = owner only.
  ('owner',     'billing.view'),
  ('manager',   'billing.view'),
  ('owner',     'billing.manage'),
  -- Offers wallet: owner + manager.
  ('owner',     'offers.view'),
  ('manager',   'offers.view'),
  -- Reports + CSV export: owner + manager (Pro+ plan gate layered on top).
  ('owner',     'reports.view'),
  ('manager',   'reports.view'),
  ('owner',     'reports.export'),
  ('manager',   'reports.export'),
  -- Audit: full 24-month = owner only; today's entries = every role
  -- (doctor scoped to her own actions in the service layer).
  ('owner',     'audit.view_full'),
  ('owner',     'audit.view_today'),
  ('manager',   'audit.view_today'),
  ('reception', 'audit.view_today'),
  ('doctor',    'audit.view_today'),
  -- Full clinic data export: owner only (OTP-gated in S5).
  ('owner',     'data.export_clinic')
ON CONFLICT (role_key, permission_key) DO NOTHING;
