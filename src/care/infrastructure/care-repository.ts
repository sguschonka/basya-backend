import type { PoolClient } from "pg";
import type {
  CareCalendar,
  CareOccurrence,
  CareOutcome,
  CareSchedule,
  CareScheduleBody,
} from "../contracts.js";
import type { ScheduleKey } from "../materialize.js";

export interface ScheduleRow extends ScheduleKey {
  version: number;
  title: string;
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
  kind: CareOccurrence["kind"];
  time_zone: string;
  local_on: string;
  local_time: string;
  scheduled_at: Date;
  status: CareOccurrence["status"] | "cancelled";
  marked_at: Date | null;
}
const scheduleFields = `owner_id,pet_id,id,version,title,kind,time_zone,
  to_char(starts_on,'YYYY-MM-DD') AS starts_on,to_char(ends_on,'YYYY-MM-DD') AS ends_on,
  frequency,ARRAY(SELECT left(t::text,5) FROM unnest(local_times) AS t) AS times,
  weekdays,remind,cancelled_at`;
const occurrenceFields = `id,schedule_id,schedule_version,title,kind,time_zone,
  to_char(local_on,'YYYY-MM-DD') AS local_on,left(local_time::text,5) AS local_time,
  scheduled_at,status,marked_at`;

const stopPendingReminder = `reminder_at=CASE WHEN reminder_state='pending' THEN NULL ELSE reminder_at END,
                   reminder_state=CASE WHEN reminder_state='pending' THEN 'stopped' ELSE reminder_state END`;
const activeCondition = `cancelled_at IS NULL AND (
  CASE WHEN frequency='once' THEN starts_on ELSE coalesce(ends_on,'infinity'::date) END
  >= ($3::timestamptz AT TIME ZONE time_zone)::date
)`;

export async function lockPet(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  exclusive = false,
) {
  const found = await tx.query(
    "SELECT id FROM pets WHERE owner_id=$1 AND id=$2 " +
      (exclusive ? "FOR UPDATE" : "FOR KEY SHARE"),
    [ownerId, petId],
  );
  return Boolean(found.rowCount);
}
export async function zoneExists(tx: PoolClient, zone: string) {
  const available = await tx.query(
    "SELECT 1 FROM pg_timezone_names WHERE name=$1",
    [zone],
  );
  return Boolean(available.rowCount);
}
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
    `INSERT INTO care_schedules (owner_id,pet_id,id,title,kind,time_zone,starts_on,ends_on,frequency,local_times,weekdays,remind)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ` +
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
         local_times=$10,weekdays=$11,remind=$12,covered_until=NULL,version=version+1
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
) {
  await tx.query(
    `UPDATE care_occurrences SET status=CASE WHEN scheduled_at>$4 THEN 'cancelled' ELSE status END,${stopPendingReminder}
       WHERE owner_id=$1 AND pet_id=$2 AND schedule_id=$3 AND status='pending' AND (scheduled_at>$4 OR reminder_state='pending')`,
    [key.owner_id, key.pet_id, key.id, now],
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
  query: Pick<CareCalendar, "from" | "to" | "timeZone">,
  cursor: readonly [string, string] | null,
  limit: number,
) {
  const result = await tx.query<OccurrenceRow>(
    `SELECT ${occurrenceFields} FROM care_occurrences
          WHERE owner_id=$1 AND pet_id=$2 AND status<>'cancelled'
            AND scheduled_at >= ($3::date::timestamp AT TIME ZONE $5)
            AND scheduled_at < (($4::date+1)::timestamp AT TIME ZONE $5)
            AND ($6::timestamptz IS NULL OR (scheduled_at,id)>($6::timestamptz,$7::uuid))
          ORDER BY scheduled_at,id LIMIT ${limit}`,
    [
      ownerId,
      petId,
      query.from,
      query.to,
      query.timeZone,
      cursor?.[0] ?? null,
      cursor?.[1] ?? null,
    ],
  );
  return result.rows;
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

export async function writeOutcome(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  id: string,
  status: CareOutcome,
  now: Date,
) {
  const changed = await tx.query<OccurrenceRow>(
    `UPDATE care_occurrences SET status=$4,marked_at=$5,${stopPendingReminder}
         WHERE owner_id=$1 AND pet_id=$2 AND id=$3 RETURNING ` +
      occurrenceFields,
    [ownerId, petId, id, status, now],
  );
  return changed.rows[0]!;
}
