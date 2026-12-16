import { PoolClient } from "pg";
import { z } from "zod";
import { AuthService } from "../auth/auth.js";
import { petId as uuid } from "../pets/contracts.js";
import { ApiError, invalidInput } from "../http/error.js";
import { CareClock } from "./clock.js";
import {
  CareCalendar,
  CareOccurrence,
  CareOutcome,
  CareSchedule,
  CareScheduleBody,
  CareScheduleInput,
} from "./contracts.js";
import {
  daysVisibleAhead,
  extendSchedule,
  ScheduleKey,
} from "./materialize.js";

interface ScheduleRow extends ScheduleKey {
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
interface OccurrenceRow {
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
const pageSize = 200;
const activeLimit = 32;
const cursorSchema = z.tuple([z.iso.datetime(), uuid]);
const encodeCursor = (row: OccurrenceRow) =>
  Buffer.from(
    JSON.stringify([row.scheduled_at.toISOString(), row.id]),
  ).toString("base64url");
function decodeCursor(value: string | undefined) {
  if (!value) return null;
  try {
    return cursorSchema.parse(
      JSON.parse(Buffer.from(value, "base64url").toString("utf8")),
    );
  } catch {
    throw invalidInput();
  }
}
const scheduleDto = (row: ScheduleRow): CareSchedule => ({
  id: row.id,
  version: row.version,
  title: row.title,
  kind: row.kind,
  timeZone: row.time_zone,
  startsOn: row.starts_on,
  endsOn: row.ends_on,
  remind: row.remind,
  recurrence:
    row.frequency === "once"
      ? { kind: "once", times: [row.times[0]!] }
      : row.frequency === "weekly"
        ? { kind: "weekly", times: row.times, weekdays: row.weekdays }
        : { kind: "daily", times: row.times },
  cancelledAt: row.cancelled_at?.toISOString() ?? null,
});
function occurrenceDto(row: OccurrenceRow, now: Date): CareOccurrence {
  if (row.status === "cancelled") throw notFound();
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    scheduleVersion: row.schedule_version,
    title: row.title,
    kind: row.kind,
    timeZone: row.time_zone,
    localDate: row.local_on,
    localTime: row.local_time,
    scheduledAt: row.scheduled_at.toISOString(),
    status: row.status,
    markedAt: row.marked_at?.toISOString() ?? null,
    overdue: row.status === "pending" && row.scheduled_at < now,
  };
}
const notFound = () => new ApiError(404, "CARE_NOT_FOUND");
const conflict = () => new ApiError(409, "CARE_VERSION_CONFLICT");
const stopPendingReminder = `reminder_at=CASE WHEN reminder_state='pending' THEN NULL ELSE reminder_at END,
                   reminder_state=CASE WHEN reminder_state='pending' THEN 'stopped' ELSE reminder_state END`;
const activeCondition = `cancelled_at IS NULL AND (
  CASE WHEN frequency='once' THEN starts_on ELSE coalesce(ends_on,'infinity'::date) END
  >= ($3::timestamptz AT TIME ZONE time_zone)::date
)`;

async function lockPet(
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
  if (!found.rowCount) throw notFound();
}
async function checkZone(tx: PoolClient, zone: string) {
  const available = await tx.query(
    "SELECT 1 FROM pg_timezone_names WHERE name=$1",
    [zone],
  );
  if (!available.rowCount) throw invalidInput();
}
async function getSchedule(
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
function isSame(row: ScheduleRow, input: CareScheduleInput) {
  return (
    !row.cancelled_at &&
    row.title === input.title &&
    row.kind === input.kind &&
    row.time_zone === input.timeZone &&
    row.starts_on === input.startsOn &&
    row.ends_on === (input.endsOn ?? null) &&
    row.frequency === input.recurrence.kind &&
    row.remind === input.remind &&
    JSON.stringify(row.times) === JSON.stringify(input.recurrence.times) &&
    (input.recurrence.kind !== "weekly" ||
      JSON.stringify(row.weekdays) ===
        JSON.stringify(input.recurrence.weekdays))
  );
}

export class CareService {
  constructor(
    private readonly auth: AuthService,
    private readonly clock: CareClock,
  ) {}

  schedules(token: string, petId: string) {
    return this.auth.asOwner(token, async (tx, owner) => {
      await lockPet(tx, owner.id, petId);
      const now = await this.clock(tx);
      const result = await tx.query<ScheduleRow>(
        "SELECT " +
          scheduleFields +
          " FROM care_schedules WHERE owner_id=$1 AND pet_id=$2 AND " +
          activeCondition +
          " ORDER BY id LIMIT " +
          activeLimit,
        [owner.id, petId, now],
      );
      return result.rows.map(scheduleDto);
    });
  }

  create(token: string, petId: string, input: CareScheduleInput) {
    return this.auth.asOwner(token, async (tx, owner) => {
      await lockPet(tx, owner.id, petId, true);
      const prior = await getSchedule(tx, owner.id, petId, input.id);
      if (prior) {
        if (!isSame(prior, input)) throw conflict();
        return scheduleDto(prior);
      }
      await checkZone(tx, input.timeZone);
      const now = await this.clock(tx);
      const counted = await tx.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM care_schedules WHERE owner_id=$1 AND pet_id=$2 AND " +
          activeCondition,
        [owner.id, petId, now],
      );
      if (counted.rows[0]!.count >= activeLimit)
        throw new ApiError(409, "CARE_ACTIVE_LIMIT");
      const result = await tx.query<ScheduleRow>(
        `INSERT INTO care_schedules (owner_id,pet_id,id,title,kind,time_zone,starts_on,ends_on,frequency,local_times,weekdays,remind)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ` +
          scheduleFields,
        [owner.id, petId, input.id, ...scheduleParams(input)],
      );
      const row = result.rows[0]!;
      await extendSchedule(tx, row, now);
      return scheduleDto(row);
    });
  }

  edit(
    token: string,
    petId: string,
    id: string,
    input: CareScheduleBody & { expectedVersion: number },
  ) {
    return this.auth.asOwner(token, async (tx, owner) => {
      await lockPet(tx, owner.id, petId, true);
      const prior = await getSchedule(tx, owner.id, petId, id);
      if (!prior) throw notFound();
      if (prior.version !== input.expectedVersion || prior.cancelled_at)
        throw conflict();
      await checkZone(tx, input.timeZone);
      const now = await this.clock(tx);
      // Check the same live quota when bringing a finished schedule back into use.
      const counted = await tx.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM care_schedules WHERE owner_id=$1 AND pet_id=$2 AND id<>$4 AND " +
          activeCondition,
        [owner.id, petId, now, id],
      );
      if (counted.rows[0]!.count >= activeLimit)
        throw new ApiError(409, "CARE_ACTIVE_LIMIT");
      await this.cancelFuture(tx, prior, now);
      const edited = await tx.query<ScheduleRow>(
        `UPDATE care_schedules SET title=$4,kind=$5,time_zone=$6,starts_on=$7,ends_on=$8,frequency=$9,
         local_times=$10,weekdays=$11,remind=$12,covered_until=NULL,version=version+1
         WHERE owner_id=$1 AND pet_id=$2 AND id=$3 RETURNING ` + scheduleFields,
        [owner.id, petId, id, ...scheduleParams(input)],
      );
      const row = edited.rows[0]!;
      await extendSchedule(tx, row, now);
      return scheduleDto(row);
    });
  }

  cancel(token: string, petId: string, id: string, expectedVersion: number) {
    return this.auth.asOwner(token, async (tx, owner) => {
      await lockPet(tx, owner.id, petId, true);
      const row = await getSchedule(tx, owner.id, petId, id);
      if (!row) throw notFound();
      if (row.cancelled_at && row.version === expectedVersion + 1)
        return scheduleDto(row);
      if (row.version !== expectedVersion || row.cancelled_at) throw conflict();
      const now = await this.clock(tx);
      await this.cancelFuture(tx, row, now);
      const changed = await tx.query<ScheduleRow>(
        "UPDATE care_schedules SET cancelled_at=$4,version=version+1 WHERE owner_id=$1 AND pet_id=$2 AND id=$3 RETURNING " +
          scheduleFields,
        [owner.id, petId, id, now],
      );
      return scheduleDto(changed.rows[0]!);
    });
  }

  private async cancelFuture(tx: PoolClient, key: ScheduleKey, now: Date) {
    await tx.query(
      `UPDATE care_occurrences SET status=CASE WHEN scheduled_at>$4 THEN 'cancelled' ELSE status END,${stopPendingReminder}
       WHERE owner_id=$1 AND pet_id=$2 AND schedule_id=$3 AND status='pending' AND (scheduled_at>$4 OR reminder_state='pending')`,
      [key.owner_id, key.pet_id, key.id, now],
    );
  }

  calendar(token: string, petId: string, query: CareCalendar) {
    const cursor = decodeCursor(query.after);
    return this.auth.asOwner(token, async (tx, owner) => {
      await lockPet(tx, owner.id, petId);
      await checkZone(tx, query.timeZone);
      const now = await this.clock(tx);
      const limit = await tx.query<{ allowed: boolean }>(
        "SELECT $1::date <= ($2::timestamptz AT TIME ZONE $3)::date+$4::integer AS allowed",
        [query.to, now, query.timeZone, daysVisibleAhead],
      );
      if (!limit.rows[0]?.allowed) throw invalidInput();
      const result = await tx.query<OccurrenceRow>(
        `SELECT ${occurrenceFields} FROM care_occurrences
          WHERE owner_id=$1 AND pet_id=$2 AND status<>'cancelled'
            AND scheduled_at >= ($3::date::timestamp AT TIME ZONE $5)
            AND scheduled_at < (($4::date+1)::timestamp AT TIME ZONE $5)
            AND ($6::timestamptz IS NULL OR (scheduled_at,id)>($6::timestamptz,$7::uuid))
          ORDER BY scheduled_at,id LIMIT ${pageSize + 1}`,
        [
          owner.id,
          petId,
          query.from,
          query.to,
          query.timeZone,
          cursor?.[0] ?? null,
          cursor?.[1] ?? null,
        ],
      );
      const page = result.rows.slice(0, pageSize);
      return {
        items: page.map((row) => occurrenceDto(row, now)),
        nextCursor:
          result.rows.length > pageSize
            ? encodeCursor(page[page.length - 1]!)
            : null,
      };
    });
  }

  outcome(token: string, petId: string, id: string, status: CareOutcome) {
    return this.auth.asOwner(token, async (tx, owner) => {
      await lockPet(tx, owner.id, petId);
      const found = await tx.query<OccurrenceRow>(
        "SELECT " +
          occurrenceFields +
          " FROM care_occurrences WHERE owner_id=$1 AND pet_id=$2 AND id=$3 FOR UPDATE",
        [owner.id, petId, id],
      );
      const row = found.rows[0];
      if (!row || row.status === "cancelled") throw notFound();
      const now = await this.clock(tx);
      if (row.status === status) return occurrenceDto(row, now);
      if (row.status !== "pending")
        throw new ApiError(409, "CARE_OUTCOME_CONFLICT");
      if (row.scheduled_at > now)
        throw new ApiError(409, "CARE_OCCURRENCE_FUTURE");
      const changed = await tx.query<OccurrenceRow>(
        `UPDATE care_occurrences SET status=$4,marked_at=$5,${stopPendingReminder}
         WHERE owner_id=$1 AND pet_id=$2 AND id=$3 RETURNING ` +
          occurrenceFields,
        [owner.id, petId, id, status, now],
      );
      return occurrenceDto(changed.rows[0]!, now);
    });
  }
}
