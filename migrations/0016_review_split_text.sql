-- Flow 4 (follow-up) — reviews: separate doctor / clinic comment columns.
-- The approved review screens (PSS-07 blank, PSS-09 edit) rate the doctor and the
-- place separately, each with its own comment box. Storing them on their own
-- columns lets the edit screen prefill faithfully and round-trip on PATCH; the
-- existing `body` column stays the combined denormalized text the public clinic
-- page (Flow 2) already renders. Additive only.

ALTER TABLE reviews
  ADD COLUMN IF NOT EXISTS doctor_body text,
  ADD COLUMN IF NOT EXISTS clinic_body text;
