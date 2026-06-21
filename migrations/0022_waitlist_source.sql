-- Flow 7 · S4 — operator waitlist management (PTS-03).
-- The only schema change: a `source` column on waitlist_entries so the operator
-- view can show the wireframe's "Added: by phone (reception)" vs "online" channel.
-- Patient self-serve joins (Flow 3/4) keep the default 'patient_online'; the
-- operator "add by phone call" path stamps 'operator_phone'. Existing rows backfill
-- to the default. Table-level grants + the tenant_isolation RLS policy (0009)
-- already cover every column, so no extra grant/policy is needed here.
ALTER TABLE waitlist_entries
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'patient_online';
