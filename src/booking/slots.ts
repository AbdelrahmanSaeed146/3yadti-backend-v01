import { sql } from "drizzle-orm";

import type { DbTransaction } from "../db/tenant.js";

/**
 * Slot generation for the booking funnel.
 *
 * Working hours come from `availability_rules` (weekly start/end per doctor/branch).
 * The slot block LENGTH and grid CADENCE come from the chosen SERVICE's duration —
 * NOT from availability_rules.slot_duration_minutes (per the locked product rule:
 * "duration drives slot length + grid alignment"). The service is picked before the
 * time step (BKG-02 → BKG-03), so its duration is known when we build the grid.
 *
 * For the requested day we expand each matching rule into a grid anchored at the
 * rule's start_time and stepping by the service duration, convert each local start
 * into an absolute instant in the clinic's timezone, then mark each slot:
 *   - taken : an active appointment whose [starts_at, ends_at) RANGE overlaps it
 *   - held  : an unreleased, unexpired hold whose RANGE overlaps it
 * Range overlap (not exact-start) is what keeps a 40-min service from being
 * double-booked by a 20-min service starting 20 minutes in.
 *
 * availability_exceptions / closures / breaks do not exist in the schema yet
 * (Flow 6), so vacations/holidays/breaks are not subtracted here — only weekly
 * rules, the lead-time window, taken appointments, and active holds.
 */

const LEAD_TIME_MINUTES = 30;

export type SlotState = "free" | "taken" | "held";

export type DoctorSlot = {
  branchId: string;
  startsAt: Date;
  endsAt: Date;
  timeLabel: string;
  state: SlotState;
};

type SlotRow = {
  branch_id: string;
  starts_at: string | Date;
  ends_at: string | Date;
  time_label: string;
  taken: boolean;
  held: boolean;
};

const TERMINAL_STATES = sql`'CancelledByPatient', 'CancelledByClinic', 'NoShow', 'Rescheduled'`;

export async function listDoctorSlots(
  tx: DbTransaction,
  input: { doctorId: string; branchId?: string | null; day: string; timezone: string; serviceDurationMinutes: number },
): Promise<DoctorSlot[]> {
  const branchFilter = input.branchId ? sql`AND r.branch_id = ${input.branchId}::uuid` : sql``;
  const dur = input.serviceDurationMinutes;

  const result = await tx.execute(sql`
    WITH rules AS (
      SELECT r.branch_id, r.start_time, r.end_time
      FROM availability_rules r
      WHERE r.doctor_id = ${input.doctorId}::uuid
        AND r.status = 'active'
        AND r.day_of_week = EXTRACT(DOW FROM ${input.day}::date)::int
        ${branchFilter}
    ),
    grid AS (
      SELECT r.branch_id, gs AS local_start
      FROM rules r,
      LATERAL generate_series(
        (${input.day}::date + r.start_time)::timestamp,
        (${input.day}::date + r.end_time)::timestamp - make_interval(mins => ${dur}),
        make_interval(mins => ${dur})
      ) AS gs
    )
    SELECT
      g.branch_id AS branch_id,
      (g.local_start AT TIME ZONE ${input.timezone}) AS starts_at,
      (g.local_start AT TIME ZONE ${input.timezone}) + make_interval(mins => ${dur}) AS ends_at,
      to_char(g.local_start, 'HH24:MI') AS time_label,
      EXISTS (
        SELECT 1 FROM appointments a
        WHERE a.doctor_id = ${input.doctorId}::uuid
          AND a.branch_id = g.branch_id
          AND a.state NOT IN (${TERMINAL_STATES})
          AND tstzrange(a.starts_at, a.ends_at) && tstzrange(
            (g.local_start AT TIME ZONE ${input.timezone}),
            (g.local_start AT TIME ZONE ${input.timezone}) + make_interval(mins => ${dur})
          )
      ) AS taken,
      EXISTS (
        SELECT 1 FROM appointment_holds h
        WHERE h.doctor_id = ${input.doctorId}::uuid
          AND h.branch_id = g.branch_id
          AND h.released_at IS NULL
          AND h.expires_at > now()
          AND tstzrange(h.starts_at, h.ends_at) && tstzrange(
            (g.local_start AT TIME ZONE ${input.timezone}),
            (g.local_start AT TIME ZONE ${input.timezone}) + make_interval(mins => ${dur})
          )
      ) AS held
    FROM grid g
    WHERE (g.local_start AT TIME ZONE ${input.timezone}) >= now() + make_interval(mins => ${LEAD_TIME_MINUTES})
    ORDER BY starts_at
  `);

  const rows = (result as unknown as { rows: SlotRow[] }).rows ?? [];

  return rows.map((row) => ({
    branchId: row.branch_id,
    startsAt: new Date(row.starts_at),
    endsAt: new Date(row.ends_at),
    timeLabel: row.time_label,
    state: row.taken ? "taken" : row.held ? "held" : "free",
  }));
}
