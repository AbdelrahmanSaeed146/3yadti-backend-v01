-- Flow 4 (Slice 4) — allow the waitlist-offer hold type.
-- A freed slot is held for the next FIFO waiter under a distinct hold type so it
-- is never confused with a patient pencil hold or an operator hold.

ALTER TABLE appointment_holds DROP CONSTRAINT IF EXISTS ck_appointment_holds_type;
ALTER TABLE appointment_holds ADD CONSTRAINT ck_appointment_holds_type CHECK (hold_type IN ('patient_pencil', 'operator', 'waitlist_offer'));
