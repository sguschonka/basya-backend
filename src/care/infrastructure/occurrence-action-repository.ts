import type { PoolClient } from "pg";
import type { CareAction } from "../contracts.js";
import type { OccurrenceRow } from "./care-repository.js";

export interface ActionKey {
  ownerId: string;
  petId: string;
  occurrenceId: string;
}

const keyOf = ({ ownerId, petId, occurrenceId }: ActionKey) => [
  ownerId,
  petId,
  occurrenceId,
];

interface ActionHistoryRow {
  revision: number;
  kind: CareAction["kind"];
  happened_at: Date;
  previous_status: "pending" | "done" | "skipped";
  status: "pending" | "done" | "skipped";
  previous_scheduled_at: Date;
  scheduled_at: Date;
  previous_marked_at: Date | null;
  marked_at: Date | null;
  previous_reminder_at: Date | null;
  reminder_at: Date | null;
}

export async function occurrenceExists(tx: PoolClient, key: ActionKey) {
  const result = await tx.query(
    "SELECT id FROM care_occurrences WHERE owner_id=$1 AND pet_id=$2 AND id=$3",
    keyOf(key),
  );
  return Boolean(result.rowCount);
}

export async function findAcknowledgment(
  tx: PoolClient,
  key: ActionKey,
  commandId: string,
) {
  const { rows } = await tx.query<{ revision: number; request_hash: Buffer }>(
    "SELECT revision,request_hash FROM care_occurrence_actions WHERE owner_id=$1 AND pet_id=$2 AND occurrence_id=$3 AND command_id=$4",
    [...keyOf(key), commandId],
  );
  return rows[0];
}

export async function listHistory(
  tx: PoolClient,
  key: ActionKey,
  beforeRevision: number | null,
  limit: number,
) {
  const { rows } = await tx.query<ActionHistoryRow>(
    `SELECT revision,kind,happened_at,previous_status,status,previous_scheduled_at,scheduled_at,
      previous_marked_at,marked_at,previous_reminder_at,reminder_at FROM care_occurrence_actions
      WHERE owner_id=$1 AND pet_id=$2 AND occurrence_id=$3 AND ($4::integer IS NULL OR revision<$4)
      ORDER BY revision DESC LIMIT $5`,
    [...keyOf(key), beforeRevision, limit],
  );
  return rows;
}

export interface ChangedOccurrence {
  status: "pending" | "done" | "skipped";
  scheduledAt: Date;
  markedAt: Date | null;
  reminderState: OccurrenceRow["reminder_state"];
  reminderAt: Date | null;
  reminderUntil: Date | null;
  manuallyRescheduled: boolean;
}

export async function writeChange(
  tx: PoolClient,
  key: ActionKey,
  old: OccurrenceRow,
  change: ChangedOccurrence,
) {
  const { rows } = await tx.query<{ action_revision: number }>(
    `UPDATE care_occurrences SET status=$4,scheduled_at=$5,marked_at=$6,reminder_state=$7,reminder_at=$8,
       reminder_until=$9,manually_rescheduled=$10,action_revision=action_revision+1
      WHERE owner_id=$1 AND pet_id=$2 AND id=$3 AND action_revision=$11 RETURNING action_revision`,
    [
      ...keyOf(key),
      change.status,
      change.scheduledAt,
      change.markedAt,
      change.reminderState,
      change.reminderAt,
      change.reminderUntil,
      change.manuallyRescheduled,
      old.action_revision,
    ],
  );
  return rows[0]?.action_revision;
}

export async function appendHistory(
  tx: PoolClient,
  key: ActionKey,
  action: CareAction,
  hash: Buffer,
  revision: number,
  now: Date,
  old: OccurrenceRow,
  change: ChangedOccurrence,
) {
  await tx.query(
    `INSERT INTO care_occurrence_actions
      (owner_id,pet_id,occurrence_id,command_id,revision,request_hash,kind,happened_at,
       previous_status,status,previous_scheduled_at,scheduled_at,previous_marked_at,marked_at,
       previous_reminder_at,reminder_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [
      ...keyOf(key),
      action.commandId,
      revision,
      hash,
      action.kind,
      now,
      old.status,
      change.status,
      old.scheduled_at,
      change.scheduledAt,
      old.marked_at,
      change.markedAt,
      old.reminder_at,
      change.reminderAt,
    ],
  );
}

export async function findRescheduleTarget(
  tx: PoolClient,
  key: ActionKey,
  scheduleId: string,
  localDate: string,
  localTime: string,
  timeZone: string,
  now: Date,
  daysVisibleAhead: number,
) {
  const result = await tx.query<{ instant: Date; until: Date }>(
    `WITH target AS (
        SELECT $5::date+$6::time AS wall,
               ($5::date+$6::time) AT TIME ZONE $7 AS instant
      )
      SELECT t.instant,
        least(t.instant+interval '30 minutes',
          ((CASE WHEN s.frequency='once' THEN $5::date ELSE s.ends_on END)+1)::timestamp
            AT TIME ZONE $7) AS until
      FROM care_schedules s CROSS JOIN target t
      WHERE s.owner_id=$1 AND s.pet_id=$2 AND s.id=$4 AND s.cancelled_at IS NULL
        AND t.instant>$8 AND (t.instant AT TIME ZONE $7)=t.wall
        AND $5::date<=($8::timestamptz AT TIME ZONE $7)::date+$9::integer
        AND (s.frequency='once' OR ($5::date>=s.starts_on AND (s.ends_on IS NULL OR $5::date<=s.ends_on)))
        AND NOT EXISTS (
          SELECT 1 FROM care_occurrences o
          WHERE o.owner_id=$1 AND o.pet_id=$2 AND o.schedule_id=$4 AND o.id<>$3 AND o.status<>'cancelled'
            AND o.scheduled_at=t.instant
        )`,
    [
      ...keyOf(key),
      scheduleId,
      localDate,
      localTime,
      timeZone,
      now,
      daysVisibleAhead,
    ],
  );
  return result.rows[0];
}
