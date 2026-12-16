# Basya backend

NestJS REST API for private pet profiles. Node 22.21+ (22.x), PostgreSQL 17.
No email verification, recovery, invitations, magic links, family access, or photos in BE-01.

## Local start

1. `npm ci`
2. `npm run build`
3. Set the environment from `.env.example` with private local values. Run
   `node --env-file=.env dist/src/database/migrate.js`, then
   `node --env-file=.env dist/src/main.js`.

Use a dedicated database. Apply migrations as its schema owner (optional
`MIGRATION_DATABASE_URL`), then apply `database/runtime-grants.sql` with
`psql -v runtime_role=your_application_role`. The runtime connection must not
own the schema, hold DDL privileges or be a superuser. Real secrets stay outside
Git. Default bind is loopback. Use HTTPS at the proxy and a trusted PostgreSQL
connection in deployed environments. Only set `TRUSTED_PROXY_IP` for the single
direct proxy if it overwrites forwarded addresses; otherwise client IP rules
use the direct connection. No cross-origin browser requests are enabled by
default.

`GOOGLE_CLIENT_IDS` takes a comma-separated list of allowed OAuth client IDs,
not a Google client secret. Missing configuration fails at startup; the app
never sends email. Tests replace Google with a local stand-in.
`AUTH_HMAC_KEY` is 32 random bytes, stored as 64 hex characters; share it
across API instances. Coordinate rotation because it resets active rate buckets
and invalidates outstanding deletion challenges. Session tokens are separate
random 256-bit values.

## API

Base: `/api/v1`. `GET /openapi.json` serves OpenAPI 3.1.

- `POST /auth/register` with `{email,password}`: **201** and
  `{token,expiresAt,account}`. Passwords must have at least 12 characters.
  There is no confirmation code or verification link. This email is an
  **unverified sign-in identifier**, never proof of mailbox ownership. A
  duplicate password registration returns 409 `AUTH_REGISTRATION_UNAVAILABLE`
  without replacing the old password or opening its account.
- `POST /auth/login` with `{email,password}` or `POST /auth/google` with
  `{idToken}`: **200** with the same session shape. Google checks the signed
  token, allowed audience, issuer, expiry and asserted verified email, then
  authenticates by Google subject. The displayed Google email is not proof
  of mailbox ownership in Basya. The same displayed email can intentionally
  have both a password account and a separate Google account, each with its
  own pets. Sign in using the method used when creating that space. Accounts
  are not linked, merged, recovered, or reset by matching an email address.
- `GET /account` returns `{id,email,method}`; `POST /auth/logout` revokes the
  active session. Protected requests use `Authorization: Bearer <token>`.
  Treat this token as secret; store it in the client platform's secure storage.
- `GET /pets`, `POST /pets`, `GET/PATCH/DELETE /pets/:id` are owner-scoped.
  On create send a client-generated UUID `id`, name, species
  (`cat`, `dog`, or `other`) and optional date-only `birthDate` (or null).
  Same ID and unchanged profile can be retried without a duplicate; an
  incompatible create gives 409. PATCH can clear birthDate with null.
- `DELETE /account` permanently removes the account, its pets and all
  sessions in one transaction. Send `{method:"password",password}` for a
  password account. For Google, first call `POST /auth/delete-challenge` with the
  active Basya session, then request a new signed Google ID token from the SDK
  with that five-minute `nonce`. Send `{method:"google",idToken}` on **the same
  Basya session**. Use a fresh account-selection/reauthentication interaction,
  not a cached sign-in token. Success is **204**. No provider revocation or
  Google-account deletion is attempted.

Errors expose only a stable `code`. `AUTH_FAILED` for invalid credentials
or incompatible authentication proofs is deliberately generic.
`AUTH_RATE_LIMITED` is 429 with `Retry-After`; honor it. Private API responses
are not cached. Keep authorization, cookies, request bodies, SQL parameters,
provider output, and database connection strings out of proxy/APM logs. Bodies
are limited to 16 KiB and compressed JSON is rejected. Passwords use salted
scrypt (N=65,536, r=8, p=2) with bounded in-process work.

Before enabling the project in any deployment, arrange periodic
`npm run auth:cleanup` with the runtime database credential. It deletes up to
500 expired entries per auth table per pass and prints only the count. Short-lived
keyed rate buckets intentionally expire even after account deletion. No
scheduler or external service is configured by this repository.

## Checks

`npm run format`, `npm run typecheck`, and `npm test` are offline after package
installation. For the integration suite use a **disposable** loopback PostgreSQL
database named `basya_fixture_…` with fixture owner `basya_fixture` and run
`TEST_DATABASE_URL=… npm run test:integration`. The suite refuses non-loopback
hosts or other database names and truncates its test tables between scenarios.
A second optional `TEST_RUNTIME_DATABASE_URL` targets the **same fixture**
using `basya_fixture_runtime` already granted via the SQL above; use it to
exercise HTTP with application privileges while setup remains under the fixture
owner. The Google provider in tests is a local stand-in.
