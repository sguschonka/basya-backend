import type { PoolClient } from "pg";

export interface ReminderCandidate {
  readonly owner_id: string;
  readonly pet_id: string;
  readonly id: string;
}

interface ReadyReminder {
  readonly scheduled_at: Date;
  readonly reminder_until: Date;
  readonly reminder_at: Date;
  readonly push_subscription_id: string | null;
  readonly push_subscription_version: number | null;
}

export interface ReminderBinding {
  readonly id: string;
  readonly version: number;
}

export interface ReminderClaim {
  readonly reminder_attempt: number;
}

const keyOf = ({ owner_id, pet_id, id }: ReminderCandidate) => [
  owner_id,
  pet_id,
  id,
];

export async function stopExpiredReminders(tx: PoolClient, now: Date) {
  await tx.query(
    "WITH expiry AS (" +
      " SELECT owner_id,pet_id,id FROM care_occurrences WHERE reminder_at<=$1 AND (" +
      " reminder_state='sending' OR (reminder_state='pending' AND (status<>'pending' OR reminder_until<=$1)))" +
      " ORDER BY reminder_at,id LIMIT 200 FOR UPDATE SKIP LOCKED)" +
      " UPDATE care_occurrences o SET reminder_state='stopped',reminder_at=NULL FROM expiry e" +
      " WHERE (o.owner_id,o.pet_id,o.id)=(e.owner_id,e.pet_id,e.id)",
    [now],
  );
}

export async function listDueReminders(
  tx: PoolClient,
  now: Date,
  attemptLimit: number,
  batchLimit: number,
): Promise<readonly ReminderCandidate[]> {
  const result = await tx.query<ReminderCandidate>(
    "SELECT owner_id,pet_id,id FROM care_occurrences o WHERE reminder_state='pending' AND status='pending' " +
      "AND reminder_at<=$1 AND reminder_until>$1 AND reminder_attempt<$2 " +
      "AND EXISTS (SELECT 1 FROM pets p WHERE (p.owner_id,p.id)=(o.owner_id,o.pet_id) AND p.archived_at IS NULL) " +
      "ORDER BY reminder_at,id LIMIT $3",
    [now, attemptLimit, batchLimit],
  );
  return result.rows;
}

export async function lockReminderOwner(tx: PoolClient, ownerId: string) {
  const result = await tx.query(
    "SELECT id FROM accounts WHERE id=$1 FOR SHARE",
    [ownerId],
  );
  return result.rows[0] !== undefined;
}

export async function lockPendingReminder(
  tx: PoolClient,
  key: ReminderCandidate,
  attemptLimit: number,
): Promise<ReadyReminder | undefined> {
  const result = await tx.query<ReadyReminder>(
    "SELECT scheduled_at,reminder_at,reminder_until,push_subscription_id,push_subscription_version FROM care_occurrences " +
      "WHERE owner_id=$1 AND pet_id=$2 AND id=$3 AND reminder_state='pending' AND status='pending' AND reminder_attempt<$4 FOR UPDATE SKIP LOCKED",
    [...keyOf(key), attemptLimit],
  );
  return result.rows[0];
}

export async function stopPendingReminder(
  tx: PoolClient,
  key: ReminderCandidate,
) {
  await tx.query(
    "UPDATE care_occurrences SET reminder_state='stopped',reminder_at=NULL WHERE owner_id=$1 AND pet_id=$2 AND id=$3",
    keyOf(key),
  );
}

export async function claimReminder(
  tx: PoolClient,
  key: ReminderCandidate,
  now: Date,
  claimSeconds: number,
  binding: ReminderBinding | null,
): Promise<ReminderClaim | undefined> {
  const result = await tx.query<ReminderClaim>(
    "UPDATE care_occurrences SET reminder_state='sending',reminder_attempt=reminder_attempt+1," +
      "reminder_at=$4::timestamptz+($5::integer*interval '1 second'),push_subscription_id=$6,push_subscription_version=$7 " +
      "WHERE owner_id=$1 AND pet_id=$2 AND id=$3 AND reminder_at<=$4 AND reminder_until>$4 RETURNING reminder_attempt",
    [
      ...keyOf(key),
      now,
      claimSeconds,
      binding?.id ?? null,
      binding?.version ?? null,
    ],
  );
  return result.rows[0];
}

export type ReminderResult =
  "accepted" | "retryable-rejected" | "stopped" | "unknown";

export async function finishReminder(
  tx: PoolClient,
  attempt: ReminderCandidate & ReminderClaim,
  result: ReminderResult,
  attemptLimit: number,
  retryAt: Date,
) {
  await tx.query(
    "UPDATE care_occurrences SET " +
      " reminder_state=CASE WHEN $5='accepted' THEN 'sent'" +
      " WHEN $5='retryable-rejected' AND reminder_attempt<$6 AND status='pending' AND NOT reminder_retry_blocked" +
      " AND $7<reminder_until THEN 'pending' ELSE 'stopped' END," +
      " reminder_at=CASE WHEN $5='retryable-rejected' AND reminder_attempt<$6 AND status='pending' AND NOT reminder_retry_blocked" +
      " AND $7<reminder_until THEN $7 ELSE NULL END" +
      " WHERE owner_id=$1 AND pet_id=$2 AND id=$3 AND reminder_attempt=$4 AND reminder_state='sending'",
    [
      ...keyOf(attempt),
      attempt.reminder_attempt,
      result,
      attemptLimit,
      retryAt,
    ],
  );
}
