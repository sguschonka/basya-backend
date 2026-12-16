import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { ApiError, invalidInput } from "../http/error.js";
import type {
  PushReference,
  PushStatus,
  PushSubscriptionInput,
} from "./contracts.js";
import { approvedEndpoint, validTarget } from "./transport.js";

interface SubscriptionRow {
  id: string;
  owner_id: string;
  version: number;
  endpoint_fingerprint: Buffer;
  endpoint: string | null;
  p256dh: string | null;
  auth_secret: string | null;
  session_hash: Buffer | null;
  endpoint_expires_at: Date | null;
  revoked_at: Date | null;
}
const brief = (row: SubscriptionRow): PushReference => ({
  id: row.id,
  version: row.version,
});
const inactive: PushStatus = { state: "inactive", subscription: null };
const fingerprint = (endpoint: string) =>
  createHash("sha256").update(endpoint).digest();
const conflict = () => new ApiError(409, "PUSH_DEVICE_CONFLICT");
const changed = () => new ApiError(409, "PUSH_REPLACE_CHANGED");

async function liveSubscription(
  tx: PoolClient,
  ownerId: string,
): Promise<SubscriptionRow | undefined> {
  const { rows } = await tx.query<SubscriptionRow>(
    "SELECT p.* FROM care_push_subscriptions p WHERE p.owner_id=$1 AND p.revoked_at IS NULL " +
      "AND (p.endpoint_expires_at IS NULL OR p.endpoint_expires_at>clock_timestamp()) " +
      "AND EXISTS(SELECT 1 FROM auth_sessions s WHERE s.account_id=$1 AND s.token_hash=p.session_hash AND s.expires_at>clock_timestamp())",
    [ownerId],
  );
  return rows[0];
}

export async function status(
  tx: PoolClient,
  ownerId: string,
  endpoint: string | null,
): Promise<PushStatus> {
  if (endpoint !== null && !approvedEndpoint(endpoint)) throw invalidInput();
  const active = await liveSubscription(tx, ownerId);
  if (!active) return inactive;
  return {
    state:
      endpoint !== null &&
      active.endpoint_fingerprint.equals(fingerprint(endpoint))
        ? "active"
        : "other-device",
    subscription: brief(active),
  };
}

const clear =
  "revoked_at=clock_timestamp(),endpoint=NULL,p256dh=NULL,auth_secret=NULL,session_hash=NULL,endpoint_expires_at=NULL";

/** Call under the owner's exclusive row lock, shared with logout. */
export async function subscribe(
  tx: PoolClient,
  ownerId: string,
  sessionHash: Buffer,
  input: PushSubscriptionInput,
): Promise<PushReference> {
  if (
    !validTarget(input) ||
    (input.expiresAt !== null && input.expiresAt <= Date.now())
  )
    throw invalidInput();
  const digest = fingerprint(input.endpoint);
  const active = await liveSubscription(tx, ownerId);
  if (
    input.replace &&
    (!active ||
      active.id !== input.replace.id ||
      active.version !== input.replace.version)
  )
    throw changed();
  if (active && !active.endpoint_fingerprint.equals(digest) && !input.replace)
    throw new ApiError(409, "PUSH_REPLACE_REQUIRED");

  // Retain provider endpoint ownership across unsubscribe. A browser switch
  // must get a fresh native endpoint; a second account cannot inherit this one.
  const target = (
    await tx.query<SubscriptionRow>(
      "SELECT * FROM care_push_subscriptions WHERE endpoint_fingerprint=$1 FOR UPDATE",
      [digest],
    )
  ).rows[0];
  if (target?.owner_id !== undefined && target.owner_id !== ownerId)
    throw conflict();
  if (
    active &&
    target?.id === active.id &&
    active.p256dh === input.keys.p256dh &&
    active.auth_secret === input.keys.auth &&
    active.session_hash?.equals(sessionHash) &&
    (active.endpoint_expires_at?.getTime() ?? null) === input.expiresAt
  )
    return brief(active);

  await tx.query(
    "UPDATE care_push_subscriptions SET " +
      clear +
      " WHERE owner_id=$1 AND revoked_at IS NULL AND id IS DISTINCT FROM $2::uuid",
    [ownerId, target?.id ?? null],
  );
  const expiresAt = input.expiresAt === null ? null : new Date(input.expiresAt);
  const values = [
    input.endpoint,
    input.keys.p256dh,
    input.keys.auth,
    sessionHash,
    expiresAt,
  ];
  if (target) {
    const { rows } = await tx.query<PushReference>(
      "UPDATE care_push_subscriptions SET version=version+1, endpoint=$2,p256dh=$3,auth_secret=$4,session_hash=$5," +
        "endpoint_expires_at=$6, enabled_at=clock_timestamp(),revoked_at=NULL WHERE id=$1 RETURNING id,version",
      [target.id, ...values],
    );
    return rows[0]!;
  }
  const { rows } = await tx.query<PushReference>(
    "INSERT INTO care_push_subscriptions(id,owner_id,endpoint_fingerprint,endpoint,p256dh,auth_secret,session_hash,endpoint_expires_at) " +
      "VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(endpoint_fingerprint) DO NOTHING RETURNING id,version",
    [randomUUID(), ownerId, digest, ...values],
  );
  if (!rows[0]) throw conflict();
  return rows[0];
}

export async function disable(
  tx: PoolClient,
  ownerId: string,
  target: PushReference,
): Promise<void> {
  await tx.query(
    "UPDATE care_push_subscriptions SET " +
      clear +
      " WHERE owner_id=$1 AND id=$2 AND version=$3 AND revoked_at IS NULL",
    [ownerId, target.id, target.version],
  );
}
