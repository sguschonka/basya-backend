import type { Pool, PoolClient } from "pg";
import type { Account } from "../contracts.js";

export interface AccountRow {
  id: string;
  email: string;
  auth_method: Account["method"];
  password_hash: string | null;
  google_subject: string | null;
}

export interface SessionRow {
  delete_nonce_hash: Buffer | null;
  nonce_live: boolean;
}

const accountProjection =
  "id, email, auth_method, password_hash, google_subject";

export async function insertPasswordAccount(
  tx: PoolClient,
  id: string,
  email: string,
  passwordHash: string,
) {
  const inserted = await tx.query<AccountRow>(
    "INSERT INTO accounts (id,email,auth_method,password_hash) VALUES ($1,$2,'password',$3) " +
      "ON CONFLICT (email) WHERE auth_method='password' DO NOTHING RETURNING " +
      accountProjection,
    [id, email, passwordHash],
  );
  return inserted.rows[0];
}

export async function findPasswordAccount(pool: Pool, email: string) {
  const found = await pool.query<AccountRow>(
    "SELECT " +
      accountProjection +
      " FROM accounts WHERE auth_method='password' AND email=$1",
    [email],
  );
  return found.rows[0];
}

export async function findGoogleAccountId(pool: Pool, subject: string) {
  const existing = await pool.query<{ id: string }>(
    "SELECT id FROM accounts WHERE google_subject=$1",
    [subject],
  );
  return existing.rows[0]?.id;
}

export async function insertGoogleAccount(
  tx: PoolClient,
  id: string,
  email: string,
  subject: string,
) {
  const inserted = await tx.query<AccountRow>(
    "INSERT INTO accounts (id,email,auth_method,google_subject) VALUES ($1,$2,'google',$3) " +
      "ON CONFLICT (google_subject) DO NOTHING RETURNING " +
      accountProjection,
    [id, email, subject],
  );
  return inserted.rows[0];
}

export async function lockGoogleAccount(tx: PoolClient, subject: string) {
  const existing = await tx.query<AccountRow>(
    "SELECT " +
      accountProjection +
      " FROM accounts WHERE google_subject=$1 FOR SHARE",
    [subject],
  );
  return existing.rows[0];
}

export async function insertSession(
  tx: PoolClient,
  tokenHash: Buffer,
  accountId: string,
) {
  const result = await tx.query<{ expires_at: Date }>(
    "INSERT INTO auth_sessions (token_hash,account_id,expires_at) VALUES ($1,$2,clock_timestamp()+interval '30 days') RETURNING expires_at",
    [tokenHash, accountId],
  );
  return result.rows[0]!.expires_at;
}

export async function lockAccount(
  tx: PoolClient,
  id: string,
  exclusive: boolean,
) {
  const result = await tx.query<AccountRow>(
    "SELECT " +
      accountProjection +
      " FROM accounts WHERE id=$1 " +
      (exclusive ? "FOR UPDATE" : "FOR SHARE"),
    [id],
  );
  return result.rows[0];
}

export async function findSessionAccount(pool: Pool, tokenHash: Buffer) {
  const found = await pool.query<AccountRow>(
    "SELECT a.id, a.email, a.auth_method, a.password_hash, a.google_subject FROM auth_sessions s " +
      "JOIN accounts a ON a.id=s.account_id WHERE s.token_hash=$1 AND s.expires_at>clock_timestamp()",
    [tokenHash],
  );
  return found.rows[0];
}

export async function findLiveSession(
  tx: PoolClient,
  tokenHash: Buffer,
  accountId: string,
  lock: boolean,
) {
  const found = await tx.query<SessionRow>(
    "SELECT delete_nonce_hash, coalesce(delete_nonce_expires_at>clock_timestamp(),false) AS nonce_live " +
      "FROM auth_sessions WHERE token_hash=$1 AND account_id=$2 AND expires_at>clock_timestamp()" +
      (lock ? " FOR SHARE" : ""),
    [tokenHash, accountId],
  );
  return found.rows[0];
}

export async function deleteSession(tx: PoolClient, tokenHash: Buffer) {
  await tx.query("DELETE FROM auth_sessions WHERE token_hash=$1", [tokenHash]);
}

export async function setDeletionNonce(
  tx: PoolClient,
  tokenHash: Buffer,
  nonceHash: Buffer,
) {
  const row = await tx.query<{ delete_nonce_expires_at: Date }>(
    "UPDATE auth_sessions SET delete_nonce_hash=$2, delete_nonce_expires_at=clock_timestamp()+interval '5 minutes' " +
      "WHERE token_hash=$1 RETURNING delete_nonce_expires_at",
    [tokenHash, nonceHash],
  );
  return row.rows[0]!.delete_nonce_expires_at;
}

export async function deleteAccount(tx: PoolClient, id: string) {
  await tx.query("DELETE FROM accounts WHERE id=$1", [id]);
}
