import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { ApiError } from "../application/api-error.js";
import type { Database } from "../database/database.js";
import type { Account, DeleteAccount } from "./contracts.js";
import {
  PasswordWork,
  digestToken,
  equalsBuffer,
  randomToken,
  scopedHash,
} from "./crypto.js";
import { authFailed, temporaryAuthFailure, unauthenticated } from "./errors.js";
import * as repository from "./infrastructure/auth-repository.js";
import type {
  AccountRow,
  SessionRow,
} from "./infrastructure/auth-repository.js";
import type { GoogleIdentity, GoogleVerifier } from "./providers.js";
import { AuthRate } from "./rate.js";

export interface AuthOptions {
  secret: Buffer;
  google: GoogleVerifier;
}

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
      const account = await repository.insertPasswordAccount(
        tx,
        randomUUID(),
        email,
        passwordHash,
      );
      if (!account) throw new ApiError(409, "AUTH_REGISTRATION_UNAVAILABLE");
      return this.issue(tx, account);
    });
  }

  async login(email: string, password: string, ip: string) {
    await this.limits.reserve("login", ip, email);
    const candidate = await repository.findPasswordAccount(this.db.pool, email);
    const valid = await this.password.verify(
      password,
      candidate?.password_hash,
    );
    if (!candidate || !valid) throw authFailed();
    return this.db.transaction(async (tx) => {
      const current = await repository.lockAccount(tx, candidate.id, false);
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
    const seen = await repository.findGoogleAccountId(
      this.db.pool,
      identity.sub,
    );
    return this.db.transaction(async (tx) => {
      if (seen) {
        const current = await repository.lockAccount(tx, seen, false);
        if (!current || current.google_subject !== identity.sub)
          throw authFailed();
        return this.issue(tx, current);
      }
      const created = await repository.insertGoogleAccount(
        tx,
        randomUUID(),
        identity.email,
        identity.sub,
      );
      if (created) return this.issue(tx, created);
      // Another first login already inserted this same provider subject. Never match by email.
      const current = await repository.lockGoogleAccount(tx, identity.sub);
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
    const expiresAt = await repository.insertSession(
      tx,
      digestToken(token),
      account.id,
    );
    return {
      token,
      expiresAt: expiresAt.toISOString(),
      account: accountDto(account),
    };
  }

  private async sessionHint(token: string): Promise<AccountRow> {
    const account = await repository.findSessionAccount(
      this.db.pool,
      digestToken(token),
    );
    if (!account) throw unauthenticated();
    return account;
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
      const account = await repository.lockAccount(tx, hint.id, exclusive);
      if (!account) throw unauthenticated();
      const tokenHash = digestToken(token);
      const session = await repository.findLiveSession(
        tx,
        tokenHash,
        account.id,
        exclusive,
      );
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
      await repository.deleteSession(tx, tokenHash);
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
        const expiresAt = await repository.setDeletionNonce(
          tx,
          tokenHash,
          this.nonceHash(nonce),
        );
        return {
          nonce,
          expiresAt: expiresAt.toISOString(),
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
      await repository.deleteAccount(tx, account.id);
    });
  }
}
