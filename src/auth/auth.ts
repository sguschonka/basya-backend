import { randomUUID } from "node:crypto";
import { PoolClient } from "pg";
import { Account, DeleteAccount } from "./contracts.js";
import { Database } from "../database/database.js";
import {
  ApiError,
  authFailed,
  temporaryAuthFailure,
  unauthenticated,
} from "../http/error.js";
import {
  PasswordWork,
  digestToken,
  equalsBuffer,
  randomToken,
  scopedHash,
} from "./crypto.js";
import { GoogleIdentity, GoogleVerifier } from "./providers.js";
import { AuthRate } from "./rate.js";

export interface AuthOptions {
  secret: Buffer;
  google: GoogleVerifier;
}

interface AccountRow {
  id: string;
  email: string;
  auth_method: Account["method"];
  password_hash: string | null;
  google_subject: string | null;
}
interface SessionRow {
  delete_nonce_hash: Buffer | null;
  nonce_live: boolean;
}

const accountProjection =
  "id, email, auth_method, password_hash, google_subject";
const accountDto = (row: AccountRow): Account => ({
  id: row.id,
  email: row.email,
  method: row.auth_method,
});

export class AuthService {
  private readonly password = new PasswordWork();
  private readonly limits: AuthRate;
  private googlePending = 0;

  constructor(
    private readonly db: Database,
    private readonly options: AuthOptions,
  ) {
    this.limits = new AuthRate(db, options.secret);
  }

  private nonceHash(nonce: string) {
    return scopedHash(this.options.secret, "google-delete-v1", nonce);
  }

  async register(email: string, password: string, ip: string) {
    await this.limits.reserve("register", ip, email);
    const passwordHash = await this.password.hash(password);
    return this.db.transaction(async (tx) => {
      const inserted = await tx.query<AccountRow>(
        "INSERT INTO accounts (id,email,auth_method,password_hash) VALUES ($1,$2,'password',$3) " +
          "ON CONFLICT (email) WHERE auth_method='password' DO NOTHING RETURNING " +
          accountProjection,
        [randomUUID(), email, passwordHash],
      );
      const account = inserted.rows[0];
      if (!account) throw new ApiError(409, "AUTH_REGISTRATION_UNAVAILABLE");
      return this.issue(tx, account);
    });
  }

  async login(email: string, password: string, ip: string) {
    await this.limits.reserve("login", ip, email);
    const found = await this.db.pool.query<AccountRow>(
      "SELECT " +
        accountProjection +
        " FROM accounts WHERE auth_method='password' AND email=$1",
      [email],
    );
    const candidate = found.rows[0];
    const valid = await this.password.verify(
      password,
      candidate?.password_hash,
    );
    if (!candidate || !valid) throw authFailed();
    return this.db.transaction(async (tx) => {
      const current = await this.lockAccount(tx, candidate.id, false);
      if (
        !current ||
        current.auth_method !== "password" ||
        current.password_hash !== candidate.password_hash
      ) {
        throw authFailed();
      }
      return this.issue(tx, current);
    });
  }

  async googleSignIn(idToken: string, ip: string) {
    await this.limits.reserve("google", ip);
    const identity = await this.verifyGoogle(idToken);
    if (!identity) throw authFailed();
    const existing = await this.db.pool.query<{ id: string }>(
      "SELECT id FROM accounts WHERE google_subject=$1",
      [identity.sub],
    );
    const seen = existing.rows[0]?.id;
    return this.db.transaction(async (tx) => {
      if (seen) {
        const current = await this.lockAccount(tx, seen, false);
        if (!current || current.google_subject !== identity.sub)
          throw authFailed();
        return this.issue(tx, current);
      }
      const inserted = await tx.query<AccountRow>(
        "INSERT INTO accounts (id,email,auth_method,google_subject) VALUES ($1,$2,'google',$3) " +
          "ON CONFLICT (google_subject) DO NOTHING RETURNING " +
          accountProjection,
        [randomUUID(), identity.email, identity.sub],
      );
      const created = inserted.rows[0];
      if (created) return this.issue(tx, created);
      // Another first login already inserted this same provider subject. Never match by email.
      const existing = await tx.query<AccountRow>(
        "SELECT " +
          accountProjection +
          " FROM accounts WHERE google_subject=$1 FOR SHARE",
        [identity.sub],
      );
      const current = existing.rows[0];
      if (!current) throw authFailed();
      return this.issue(tx, current);
    });
  }

  private async verifyGoogle(idToken: string): Promise<GoogleIdentity | null> {
    if (this.googlePending >= 8) throw temporaryAuthFailure();
    this.googlePending++;
    try {
      return await this.options.google.verify(idToken);
    } finally {
      this.googlePending--;
    }
  }

  private async issue(tx: PoolClient, account: AccountRow) {
    const token = randomToken();
    const result = await tx.query<{ expires_at: Date }>(
      "INSERT INTO auth_sessions (token_hash,account_id,expires_at) VALUES ($1,$2,clock_timestamp()+interval '30 days') RETURNING expires_at",
      [digestToken(token), account.id],
    );
    return {
      token,
      expiresAt: result.rows[0]!.expires_at.toISOString(),
      account: accountDto(account),
    };
  }

  private async lockAccount(
    tx: PoolClient,
    id: string,
    exclusive: boolean,
  ): Promise<AccountRow | undefined> {
    const result = await tx.query<AccountRow>(
      "SELECT " +
        accountProjection +
        " FROM accounts WHERE id=$1 " +
        (exclusive ? "FOR UPDATE" : "FOR SHARE"),
      [id],
    );
    return result.rows[0];
  }

  private async sessionHint(token: string): Promise<AccountRow> {
    const found = await this.db.pool.query<AccountRow>(
      "SELECT a.id, a.email, a.auth_method, a.password_hash, a.google_subject FROM auth_sessions s " +
        "JOIN accounts a ON a.id=s.account_id WHERE s.token_hash=$1 AND s.expires_at>clock_timestamp()",
      [digestToken(token)],
    );
    if (!found.rows[0]) throw unauthenticated();
    return found.rows[0];
  }

  private async withSession<T>(
    token: string,
    hint: AccountRow,
    exclusive: boolean,
    work: (
      tx: PoolClient,
      account: AccountRow,
      session: SessionRow,
      tokenHash: Buffer,
    ) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      const account = await this.lockAccount(tx, hint.id, exclusive);
      if (!account) throw unauthenticated();
      const tokenHash = digestToken(token);
      const found = await tx.query<SessionRow>(
        "SELECT delete_nonce_hash, coalesce(delete_nonce_expires_at>clock_timestamp(),false) AS nonce_live " +
          "FROM auth_sessions WHERE token_hash=$1 AND account_id=$2 AND expires_at>clock_timestamp()" +
          (exclusive ? " FOR SHARE" : ""),
        [tokenHash, account.id],
      );
      const session = found.rows[0];
      if (!session) throw unauthenticated();
      return work(tx, account, session, tokenHash);
    });
  }

  async asOwner<T>(
    token: string,
    work: (tx: PoolClient, account: Account) => Promise<T>,
  ) {
    const hint = await this.sessionHint(token);
    return this.withSession(token, hint, false, (tx, account) =>
      work(tx, accountDto(account)),
    );
  }

  async asOwnerExclusive<T>(
    token: string,
    work: (tx: PoolClient, account: Account, sessionHash: Buffer) => Promise<T>,
  ) {
    const hint = await this.sessionHint(token);
    return this.withSession(
      token,
      hint,
      true,
      (tx, account, _session, tokenHash) =>
        work(tx, accountDto(account), tokenHash),
    );
  }

  async account(token: string) {
    return this.asOwner(token, async (_tx, account) => account);
  }

  async logout(token: string) {
    return this.asOwnerExclusive(token, async (tx, _owner, tokenHash) => {
      // The session deletion trigger revokes only the device bound to this token.
      await tx.query("DELETE FROM auth_sessions WHERE token_hash=$1", [
        tokenHash,
      ]);
    });
  }

  async deleteChallenge(token: string, ip: string) {
    const hint = await this.sessionHint(token);
    await this.limits.reserve("challenge", ip, hint.id);
    return this.withSession(
      token,
      hint,
      true,
      async (tx, account, _session, tokenHash) => {
        if (account.auth_method !== "google") throw authFailed();
        const nonce = randomToken();
        const row = await tx.query<{ delete_nonce_expires_at: Date }>(
          "UPDATE auth_sessions SET delete_nonce_hash=$2, delete_nonce_expires_at=clock_timestamp()+interval '5 minutes' " +
            "WHERE token_hash=$1 RETURNING delete_nonce_expires_at",
          [tokenHash, this.nonceHash(nonce)],
        );
        return {
          nonce,
          expiresAt: row.rows[0]!.delete_nonce_expires_at.toISOString(),
        };
      },
    );
  }

  async deleteAccount(token: string, body: DeleteAccount, ip: string) {
    const hint = await this.sessionHint(token);
    await this.limits.reserve("delete", ip, hint.id);
    if (hint.auth_method !== body.method) throw authFailed();
    let google: GoogleIdentity | null = null;
    if (body.method === "password") {
      if (!(await this.password.verify(body.password, hint.password_hash)))
        throw authFailed();
    } else {
      google = await this.verifyGoogle(body.idToken);
      if (!google?.nonce || google.sub !== hint.google_subject)
        throw authFailed();
    }
    return this.withSession(token, hint, true, async (tx, account, session) => {
      if (account.auth_method !== body.method) throw authFailed();
      if (body.method === "password") {
        if (account.password_hash !== hint.password_hash) throw authFailed();
      } else if (
        google?.sub !== account.google_subject ||
        !google.nonce ||
        !session.nonce_live ||
        !session.delete_nonce_hash ||
        !equalsBuffer(session.delete_nonce_hash, this.nonceHash(google.nonce))
      ) {
        throw authFailed();
      }
      await tx.query("DELETE FROM accounts WHERE id=$1", [account.id]);
    });
  }
}
