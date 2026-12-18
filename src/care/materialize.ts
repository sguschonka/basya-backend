import { PoolClient } from "pg";
import { Database } from "../database/database.js";
import { CareClock, careClock } from "./clock.js";

export const materializationDays = 60;
export const daysVisibleAhead = 56;
const maintenanceBatch = 24;
export interface ScheduleKey {
  owner_id: string;
  pet_id: string;
  id: string;
}

// Caller locks the schedule. Use only local calendar arithmetic; UTC +24h drifts across DST.
// Edits retire future pending rows first. A still-visible older wall slot is history, not a new dose.
export async function extendSchedule(
  tx: PoolClient,
  key: ScheduleKey,
  now: Date,
) {
  await tx.query(
    `WITH local_window AS (
      SELECT s.*, ($4::timestamptz AT TIME ZONE s.time_zone)::date AS today,
             CASE WHEN frequency='once' THEN starts_on ELSE ends_on END AS effective_end
      FROM care_schedules s WHERE owner_id=$1 AND pet_id=$2 AND id=$3 AND cancelled_at IS NULL
        AND EXISTS (SELECT 1 FROM pets p WHERE (p.owner_id,p.id)=(s.owner_id,s.pet_id) AND p.archived_at IS NULL)
    ), plan AS (
      SELECT w.*, greatest(starts_on,today,coalesce(covered_until+1,starts_on)) AS first_day,
             least(today+$5::integer,coalesce(effective_end,today+$5::integer)) AS last_day
      FROM local_window w
    ), candidates AS (
      SELECT w.*, w.first_day+days.n AS local_on, t.clock_time,
             (w.first_day+days.n+t.clock_time) AT TIME ZONE w.time_zone AS instant
      FROM plan w
      CROSS JOIN LATERAL generate_series(0,w.last_day-w.first_day) AS days(n)
      CROSS JOIN LATERAL unnest(w.local_times) AS t(clock_time)
      WHERE w.frequency <> 'weekly' OR extract(isodow FROM w.first_day+days.n)=ANY(w.weekdays)
    ), materialized AS (
      INSERT INTO care_occurrences
        (owner_id,pet_id,schedule_id,schedule_version,title,kind,measurement,time_zone,local_on,local_time,
         scheduled_at,reminder_state,reminder_at,reminder_until)
      SELECT owner_id,pet_id,id,version,title,kind,measurement,time_zone,local_on,clock_time,instant,
             CASE WHEN remind THEN 'pending' END,
             CASE WHEN remind THEN instant END,
             CASE WHEN remind THEN least(instant+interval '30 minutes',
                    (effective_end+1)::timestamp AT TIME ZONE time_zone) END
      FROM candidates c
      WHERE instant > $4::timestamptz
        AND (instant AT TIME ZONE time_zone)=local_on+clock_time
        AND NOT EXISTS (
          SELECT 1 FROM care_occurrences earlier
          WHERE earlier.owner_id=c.owner_id AND earlier.pet_id=c.pet_id
            AND earlier.schedule_id=c.id
            AND ((earlier.schedule_version<c.version AND earlier.local_on=c.local_on AND earlier.local_time=c.clock_time)
              OR (earlier.manually_rescheduled AND earlier.scheduled_at=c.instant))
            AND earlier.status<>'cancelled'
        )
      ON CONFLICT (owner_id,pet_id,schedule_id,schedule_version,local_on,local_time) DO NOTHING
    )
    UPDATE care_schedules s SET covered_until=w.last_day
    FROM plan w WHERE (s.owner_id,s.pet_id,s.id)=(w.owner_id,w.pet_id,w.id)
      AND (s.covered_until IS NULL OR s.covered_until<w.last_day)`,
    [key.owner_id, key.pet_id, key.id, now, materializationDays],
  );
}

// DB-only bounded maintenance; no background timer or network integration here.
export async function extendCareSchedules(
  db: Database,
  clock: CareClock = careClock,
) {
  return db.transaction(async (tx) => {
    const now = await clock(tx);
    const found = await tx.query<ScheduleKey>(
      `SELECT owner_id,pet_id,id FROM care_schedules s
      WHERE cancelled_at IS NULL
        AND EXISTS (SELECT 1 FROM pets p WHERE (p.owner_id,p.id)=(s.owner_id,s.pet_id) AND p.archived_at IS NULL)
        AND coalesce(covered_until,'-infinity'::date) < least(
          ($1::timestamptz AT TIME ZONE time_zone)::date+$2::integer,
          coalesce(CASE WHEN frequency='once' THEN starts_on ELSE ends_on END,'infinity'::date)
        )
      ORDER BY covered_until NULLS FIRST,owner_id,pet_id,id
      LIMIT $3 FOR UPDATE SKIP LOCKED`,
      [now, materializationDays, maintenanceBatch],
    );
    for (const key of found.rows) await extendSchedule(tx, key, now);
    return found.rowCount ?? 0;
  });
}
