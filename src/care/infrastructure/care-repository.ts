import type { PoolClient } from "pg";
import type {
  CareCalendar,
  CareOccurrence,
  CareSchedule,
  CareScheduleBody,
} from "../contracts.js";
import type { ScheduleKey } from "../materialize.js";

export interface ScheduleRow extends ScheduleKey {
  version: number;
  managed: boolean;
  title: string;
  measurement: "weight" | null;
  kind: CareSchedule["kind"];
  time_zone: string;
  starts_on: string;
  ends_on: string | null;
  frequency: CareSchedule["recurrence"]["kind"];
  times: string[];
  weekdays: number[];
  remind: boolean;
  cancelled_at: Date | null;
}
export interface OccurrenceRow {
  id: string;
  schedule_id: string;
  schedule_version: number;
  title: string;
  measurement: "weight" | null;
  kind: CareOccurrence["kind"];
  time_zone: string;
  local_on: string;
  local_time: string;
  scheduled_at: Date;
  status: CareOccurrence["status"] | "cancelled";
  marked_at: Date | null;
  reminder_state: "pending" | "sending" | "sent" | "stopped" | null;
  reminder_at: Date | null;
  reminder_until: Date | null;
  reminder_attempt: number;
  action_revision: number;
  manually_rescheduled: boolean;
}
const scheduleFields = `owner_id,pet_id,id,version,managed,title,kind,measurement,time_zone,
  to_char(starts_on,'YYYY-MM-DD') AS starts_on,to_char(ends_on,'YYYY-MM-DD') AS ends_on,
  frequency,ARRAY(SELECT left(t::text,5) FROM unnest(local_times) AS t) AS times,
  weekdays,remind,cancelled_at`;
const occurrenceFields = `id,schedule_id,schedule_version,title,kind,measurement,time_zone,
  to_char(CASE WHEN manually_rescheduled THEN (scheduled_at AT TIME ZONE time_zone)::date ELSE local_on END,'YYYY-MM-DD') AS local_on,
  CASE WHEN manually_rescheduled THEN to_char(scheduled_at AT TIME ZONE time_zone,'HH24:MI') ELSE left(local_time::text,5) END AS local_time,
  scheduled_at,status,marked_at,reminder_state,reminder_at,reminder_until,reminder_attempt,action_revision,manually_rescheduled`;

const stopPendingReminder = `reminder_at=CASE WHEN reminder_state='pending' THEN NULL ELSE reminder_at END,
                   reminder_state=CASE WHEN reminder_state='pending' THEN 'stopped' ELSE reminder_state END`;
const activeCondition = `cancelled_at IS NULL AND (
  CASE WHEN frequency='once' THEN starts_on ELSE coalesce(ends_on,'infinity'::date) END
  >= ($3::timestamptz AT TIME ZONE time_zone)::date
  OR EXISTS (
    SELECT 1 FROM care_occurrences moved
    WHERE moved.owner_id=care_schedules.owner_id AND moved.pet_id=care_schedules.pet_id
      AND moved.schedule_id=care_schedules.id AND moved.manually_rescheduled AND moved.status='pending'
      AND (moved.scheduled_at AT TIME ZONE care_schedules.time_zone)::date
        >= ($3::timestamptz AT TIME ZONE care_schedules.time_zone)::date
  )
)`;

export async function lockSchedule(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  id: string,
) {
  return (
    await tx.query<ScheduleRow>(
      "SELECT " +
        scheduleFields +
        " FROM care_schedules WHERE owner_id=$1 AND pet_id=$2 AND id=$3 FOR UPDATE",
      [ownerId, petId, id],
    )
  ).rows[0];
}
function scheduleParams(body: CareScheduleBody) {
  return [
    body.title,
    body.kind,
    body.timeZone,
    body.startsOn,
    body.endsOn ?? null,
    body.recurrence.kind,
    body.recurrence.times,
    body.recurrence.kind === "weekly" ? body.recurrence.weekdays : [],
    body.remind,
    body.measurement ?? null,
  ];
}

export async function listActiveSchedules(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  now: Date,
  limit: number,
) {
  const result = await tx.query<ScheduleRow>(
    "SELECT " +
      scheduleFields +
      " FROM care_schedules WHERE owner_id=$1 AND pet_id=$2 AND " +
      activeCondition +
      " ORDER BY id LIMIT " +
      limit,
    [ownerId, petId, now],
  );
  return result.rows;
}

export async function countActiveSchedules(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  now: Date,
  exceptId?: string,
) {
  const counted =
    exceptId === undefined
      ? await tx.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM care_schedules WHERE owner_id=$1 AND pet_id=$2 AND " +
            activeCondition,
          [ownerId, petId, now],
        )
      : await tx.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM care_schedules WHERE owner_id=$1 AND pet_id=$2 AND id<>$4 AND " +
            activeCondition,
          [ownerId, petId, now, exceptId],
        );
  return counted.rows[0]!.count;
}

export async function insertSchedule(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  id: string,
  body: CareScheduleBody,
) {
  const result = await tx.query<ScheduleRow>(
    `INSERT INTO care_schedules (owner_id,pet_id,id,title,kind,measurement,time_zone,starts_on,ends_on,frequency,local_times,weekdays,remind)
         VALUES ($1,$2,$3,$4,$5,$13,$6,$7,$8,$9,$10,$11,$12) RETURNING ` +
      scheduleFields,
    [ownerId, petId, id, ...scheduleParams(body)],
  );
  return result.rows[0]!;
}

export async function updateSchedule(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  id: string,
  body: CareScheduleBody,
) {
  const edited = await tx.query<ScheduleRow>(
    `UPDATE care_schedules SET title=$4,kind=$5,time_zone=$6,starts_on=$7,ends_on=$8,frequency=$9,
         local_times=$10,weekdays=$11,remind=$12,measurement=$13,covered_until=NULL,version=version+1
         WHERE owner_id=$1 AND pet_id=$2 AND id=$3 RETURNING ` + scheduleFields,
    [ownerId, petId, id, ...scheduleParams(body)],
  );
  return edited.rows[0]!;
}

export async function cancelSchedule(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  id: string,
  now: Date,
) {
  const changed = await tx.query<ScheduleRow>(
    "UPDATE care_schedules SET cancelled_at=$4,version=version+1 WHERE owner_id=$1 AND pet_id=$2 AND id=$3 RETURNING " +
      scheduleFields,
    [ownerId, petId, id, now],
  );
  return changed.rows[0]!;
}

export async function cancelFutureOccurrences(
  tx: PoolClient,
  key: ScheduleKey,
  now: Date,
  preserveManualMoves = false,
) {
  await tx.query(
    `UPDATE care_occurrences SET status=CASE WHEN scheduled_at>$4 THEN 'cancelled' ELSE status END,${stopPendingReminder}
       WHERE owner_id=$1 AND pet_id=$2 AND schedule_id=$3 AND status='pending' AND (scheduled_at>$4 OR reminder_state='pending')
         AND (NOT $5::boolean OR NOT manually_rescheduled)`,
    [key.owner_id, key.pet_id, key.id, now, preserveManualMoves],
  );
}

export async function hasPendingManualMove(tx: PoolClient, key: ScheduleKey) {
  const result = await tx.query(
    "SELECT id FROM care_occurrences WHERE owner_id=$1 AND pet_id=$2 AND schedule_id=$3 " +
      "AND manually_rescheduled AND status='pending' LIMIT 1",
    [key.owner_id, key.pet_id, key.id],
  );
  return Boolean(result.rowCount);
}

export async function suppressScheduleReminders(
  tx: PoolClient,
  key: ScheduleKey,
) {
  // Mark an in-flight row without changing its evidence. Its eventual known
  // rejection must not start another delivery after reminders were turned off.
  await tx.query(
    "UPDATE care_occurrences SET reminder_retry_blocked=true," +
      `${stopPendingReminder}` +
      " WHERE owner_id=$1 AND pet_id=$2 AND schedule_id=$3 " +
      "AND reminder_state IN ('pending','sending')",
    [key.owner_id, key.pet_id, key.id],
  );
}

// Caller holds the owning pet FOR UPDATE; maintenance uses schedule -> occurrence.
export async function pauseArchivedPetCare(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  at: Date,
) {
  await tx.query(
    "UPDATE care_schedules SET cancelled_at=$3,version=version+1 " +
      "WHERE owner_id=$1 AND pet_id=$2 AND cancelled_at IS NULL",
    [ownerId, petId, at],
  );
  // Do not clear an in-flight lease: a known completion still records its honest
  // outcome. A rejected attempt cannot schedule a retry for this archived pet.
  await tx.query(
    `UPDATE care_occurrences SET
        status=CASE WHEN status='pending' AND scheduled_at>$3 THEN 'cancelled' ELSE status END,
        reminder_retry_blocked=CASE WHEN reminder_state IN ('pending','sending') THEN true ELSE reminder_retry_blocked END,
        ${stopPendingReminder}
      WHERE owner_id=$1 AND pet_id=$2
        AND ((status='pending' AND scheduled_at>$3) OR reminder_state IN ('pending','sending'))`,
    [ownerId, petId, at],
  );
}

export async function canReadCalendarThrough(
  tx: PoolClient,
  to: string,
  now: Date,
  timeZone: string,
  daysVisibleAhead: number,
) {
  const limit = await tx.query<{ allowed: boolean }>(
    "SELECT $1::date <= ($2::timestamptz AT TIME ZONE $3)::date+$4::integer AS allowed",
    [to, now, timeZone, daysVisibleAhead],
  );
  return limit.rows[0]?.allowed ?? false;
}

export async function listCalendarRows(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  query: Pick<CareCalendar, "from" | "to" | "timeZone" | "kind" | "status">,
  cursor: readonly [string, string] | null,
  limit: number,
) {
  const result = await tx.query<OccurrenceRow>(
    `SELECT ${occurrenceFields} FROM care_occurrences
          WHERE owner_id=$1 AND pet_id=$2 AND status<>'cancelled'
            AND scheduled_at >= ($3::date::timestamp AT TIME ZONE $5)
            AND scheduled_at < (($4::date+1)::timestamp AT TIME ZONE $5)
            AND ($6::timestamptz IS NULL OR (scheduled_at,id)>($6::timestamptz,$7::uuid))
            AND ($8::text IS NULL OR kind=$8)
            AND ($9::text IS NULL OR status=$9)
          ORDER BY scheduled_at,id LIMIT $10`,
    [
      ownerId,
      petId,
      query.from,
      query.to,
      query.timeZone,
      cursor?.[0] ?? null,
      cursor?.[1] ?? null,
      query.kind ?? null,
      query.status ?? null,
      limit,
    ],
  );
  return result.rows;
}

export async function lockOccurrenceSchedule(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  id: string,
) {
  return Boolean(
    (
      await tx.query(
        "SELECT s.id FROM care_occurrences o JOIN care_schedules s " +
          "ON (s.owner_id,s.pet_id,s.id)=(o.owner_id,o.pet_id,o.schedule_id) " +
          "WHERE o.owner_id=$1 AND o.pet_id=$2 AND o.id=$3 FOR UPDATE OF s",
        [ownerId, petId, id],
      )
    ).rowCount,
  );
}

export async function lockOccurrence(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  id: string,
) {
  const found = await tx.query<OccurrenceRow>(
    "SELECT " +
      occurrenceFields +
      " FROM care_occurrences WHERE owner_id=$1 AND pet_id=$2 AND id=$3 FOR UPDATE",
    [ownerId, petId, id],
  );
  return found.rows[0];
}

interface TodayStats {
  local_date: string;
  from_date: string;
  to_date: string;
  total: number;
  done: number;
  skipped: number;
  pending: number;
}
type TodayBucket = "overdue" | "today" | "upcoming";
export type TodayRow = TodayStats &
  ({ bucket: null } | ({ bucket: TodayBucket } & OccurrenceRow));
export async function readTodayRows(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  now: Date,
  timeZone: string,
  horizon: number,
  previewLimit: number,
  archived: boolean,
) {
  const result = await tx.query<TodayRow>(
    `WITH day AS (
       SELECT ($3::timestamptz AT TIME ZONE $4)::date AS local_day
     ), bounds AS (
       SELECT local_day,local_day-$5::integer AS first_day,local_day+$5::integer AS last_day,
         ((local_day-$5::integer)::timestamp AT TIME ZONE $4) AS first_utc,
         (local_day::timestamp AT TIME ZONE $4) AS today_utc,
         ((local_day+1)::timestamp AT TIME ZONE $4) AS tomorrow_utc,
         ((local_day+$5::integer+1)::timestamp AT TIME ZONE $4) AS end_utc
       FROM day
     ), scoped AS (
       SELECT ${occurrenceFields},
         scheduled_at>=b.today_utc AND scheduled_at<b.tomorrow_utc AS is_today,
         CASE
           WHEN status='pending' AND scheduled_at<$3 THEN 'overdue'
           WHEN scheduled_at<b.tomorrow_utc THEN 'today'
           ELSE 'upcoming'
         END AS bucket
       FROM care_occurrences CROSS JOIN bounds b
       WHERE owner_id=$1 AND pet_id=$2 AND status<>'cancelled' AND NOT $7::boolean
         AND scheduled_at>=b.first_utc AND scheduled_at<b.end_utc
         AND ((scheduled_at>=b.today_utc AND scheduled_at<b.tomorrow_utc) OR status='pending')
     ), stats AS (
       SELECT count(*) FILTER(WHERE is_today)::integer AS total,
         count(*) FILTER(WHERE is_today AND status='done')::integer AS done,
         count(*) FILTER(WHERE is_today AND status='skipped')::integer AS skipped,
         count(*) FILTER(WHERE is_today AND status='pending')::integer AS pending
       FROM scoped
     ), ranked AS (
       SELECT *,row_number() OVER (PARTITION BY bucket ORDER BY scheduled_at,id) AS rank
       FROM scoped
     )
     SELECT to_char(b.local_day,'YYYY-MM-DD') AS local_date,
       to_char(b.first_day,'YYYY-MM-DD') AS from_date,to_char(b.last_day,'YYYY-MM-DD') AS to_date,
       stats.*,ranked.*
     FROM bounds b CROSS JOIN stats LEFT JOIN ranked ON ranked.rank<=$6
     ORDER BY ranked.bucket,ranked.scheduled_at,ranked.id`,
    [ownerId, petId, now, timeZone, horizon, previewLimit + 1, archived],
  );
  return result.rows;
}
