-- Flow 9 S3 — Promo codes & the offers wallet (3yadti → clinic; never patient).
--
-- Two tables turn the "validated live, shows exactly what it gives before
-- applying" onboarding promo (P1.5 step 7) + the "My Offers" wallet (P1.5, B4)
-- into a real redeem engine:
--
--   promo_codes      — the GLOBAL catalog of issuable codes (like roles /
--                      permissions / specialties — NO tenant RLS). Each code
--                      carries ONE benefit on ONE axis (B4: price ⊥ credits):
--                        · percentage    — % off (currency-proof; the old fixed
--                                          amount was rejected, Rounds 26–29 A4)
--                        · free_period   — N free months
--                        · bonus_credits — a one-time credit top-up
--                      plus duration (first_cycle / n_cycles / lifetime), package
--                      eligibility, expiry, and redemption caps (per-code max +
--                      per-clinic-once). The founder admin (admin.rezrv.com) will
--                      author these; until that surface ships they are SEEDED
--                      below (the Founding-100 acquisition set).
--   offer_redemptions — tenant-RLS wallet: one row per code a clinic redeems,
--                      with its lifecycle status (available/scheduled/active/
--                      used/expired) — "nothing he was promised can silently
--                      disappear" (P1.5).
--
-- SIMULATED until the pre-prod hardening pass: real card charging. A price-axis
-- benefit (percentage / free_period) is RECORDED on the redemption and surfaced
-- on the panel (active_offer); it is not charged. The credit-axis benefit
-- (bonus_credits) is applied for real against the S1/S2 credit wallet. Phased
-- founding sequencing (free → 50% → full) and support-issued per-clinic codes
-- ride the founder admin + billing cron in hardening; S3 is single-benefit codes.
--
-- RBAC: the perms already exist (migration 0026) — offers.view (owner+manager)
-- reads the wallet; billing.manage (owner) redeems. No perm changes here.

-- ============================================================
-- Tables
-- ============================================================

CREATE TABLE IF NOT EXISTS promo_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL,
  program text NOT NULL,                              -- acquisition | win_back | loyalty
  benefit_axis text NOT NULL,                         -- price | credits
  benefit_type text NOT NULL,                         -- percentage | free_period | bonus_credits
  benefit_value integer NOT NULL,                     -- pct (1-100) | free months | bonus credits
  duration_kind text NOT NULL DEFAULT 'first_cycle',  -- first_cycle | n_cycles | lifetime
  duration_cycles integer,                            -- months for n_cycles (and mirrors free_period months)
  eligible_packages text[],                           -- NULL = every tier
  max_redemptions integer,                            -- NULL = unlimited
  redemption_count integer NOT NULL DEFAULT 0,
  per_clinic_once boolean NOT NULL DEFAULT true,
  starts_at timestamptz,                              -- NULL = redeemable immediately
  expires_at timestamptz,                             -- NULL = no expiry
  is_active boolean NOT NULL DEFAULT true,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_promo_codes_code UNIQUE (code),
  CONSTRAINT ck_promo_codes_program CHECK (program IN ('acquisition', 'win_back', 'loyalty')),
  CONSTRAINT ck_promo_codes_axis CHECK (benefit_axis IN ('price', 'credits')),
  CONSTRAINT ck_promo_codes_type CHECK (benefit_type IN ('percentage', 'free_period', 'bonus_credits')),
  CONSTRAINT ck_promo_codes_duration CHECK (duration_kind IN ('first_cycle', 'n_cycles', 'lifetime')),
  CONSTRAINT ck_promo_codes_value CHECK (benefit_value > 0),
  CONSTRAINT ck_promo_codes_pct CHECK (benefit_type <> 'percentage' OR benefit_value <= 100),
  -- The axis must match the type: price ↔ percentage|free_period, credits ↔ bonus_credits.
  CONSTRAINT ck_promo_codes_axis_type CHECK (
    (benefit_axis = 'price' AND benefit_type IN ('percentage', 'free_period')) OR
    (benefit_axis = 'credits' AND benefit_type = 'bonus_credits')
  )
);

CREATE TABLE IF NOT EXISTS offer_redemptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  promo_code_id uuid NOT NULL,
  code text NOT NULL,                                 -- snapshot of the code at redemption
  program text NOT NULL,
  benefit_axis text NOT NULL,
  benefit_type text NOT NULL,
  benefit_value integer NOT NULL,
  duration_kind text NOT NULL DEFAULT 'first_cycle',
  status text NOT NULL DEFAULT 'active',              -- available | scheduled | active | used | expired
  redeemed_by_user_id uuid,
  redeemed_at timestamptz NOT NULL DEFAULT now(),
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz,                                -- NULL = lifetime / one-time
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_offer_redemptions_tenants FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  CONSTRAINT fk_offer_redemptions_promo FOREIGN KEY (promo_code_id) REFERENCES promo_codes (id) ON DELETE RESTRICT,
  CONSTRAINT fk_offer_redemptions_user FOREIGN KEY (redeemed_by_user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT ck_offer_redemptions_status CHECK (status IN ('available', 'scheduled', 'active', 'used', 'expired'))
);
CREATE INDEX IF NOT EXISTS idx_offer_redemptions_tenant_redeemed ON offer_redemptions (tenant_id, redeemed_at DESC);
CREATE INDEX IF NOT EXISTS idx_offer_redemptions_tenant_code ON offer_redemptions (tenant_id, promo_code_id);

-- ============================================================
-- Row-Level Security — offer_redemptions is tenant-scoped (the wallet);
-- promo_codes is a global catalog (no RLS), like roles / permissions / specialties.
-- ============================================================

ALTER TABLE offer_redemptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE offer_redemptions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS offer_redemptions_tenant_isolation ON offer_redemptions;
CREATE POLICY offer_redemptions_tenant_isolation ON offer_redemptions
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

-- ============================================================
-- Runtime role grants (app_runtime is non-superuser). The default privileges set
-- in 0002 already cover new tables; these are explicit for parity with 0026.
-- promo_codes: SELECT + UPDATE (the redemption_count bump); the founder admin
-- gets INSERT later. offer_redemptions: full CRUD under RLS.
-- ============================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT SELECT, UPDATE ON promo_codes TO app_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON offer_redemptions TO app_runtime;
  END IF;
END $$;

-- ============================================================
-- Seed — the pilot acquisition set (the Founding Offer) + one sample of each
-- remaining benefit shape, so validate/redeem and the wallet are exercisable
-- before the founder authoring surface ships. Idempotent on the code.
-- ============================================================

INSERT INTO promo_codes
  (code, program, benefit_axis, benefit_type, benefit_value, duration_kind, duration_cycles, eligible_packages, max_redemptions, per_clinic_once, expires_at, metadata)
VALUES
  -- The Founding 100 — 3 free months on any paid plan (the headline acquisition offer).
  ('FOUNDING100', 'acquisition', 'price', 'free_period', 3, 'n_cycles', 3, ARRAY['starter','pro','premium'], 100, true, now() + interval '1 year', '{"campaign":"founding_100"}'),
  -- 50% off the first six cycles — the standalone half-price acquisition code.
  ('WELCOME50',   'acquisition', 'price', 'percentage', 50, 'n_cycles', 6, ARRAY['starter','pro','premium'], NULL, true, now() + interval '1 year', '{}'),
  -- 20% off for life while subscribed — a Pro/Premium loyalty discount.
  ('PRO20LIFE',   'loyalty',     'price', 'percentage', 20, 'lifetime', NULL, ARRAY['pro','premium'], NULL, true, NULL, '{}'),
  -- 500 bonus credits — a one-time quota gift (coexists with any price offer).
  ('CREDITS500',  'loyalty',     'credits', 'bonus_credits', 500, 'first_cycle', NULL, NULL, NULL, true, NULL, '{}')
ON CONFLICT (code) DO NOTHING;
