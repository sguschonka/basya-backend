import { applyMigrations } from "../src/database/migrate.js";
import { createApp } from "../src/app.js";
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { randomUUID, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { z } from "zod";
import { authResponses } from "../src/auth/contracts.js";
import { petResponses } from "../src/pets/contracts.js";
import {
  alternatePassword,
  fixtureEmail,
  integrationDatabaseUrl,
  password,
  testKey,
} from "./fixtures.js";

type Claims = {
  sub: string;
  email: string;
  nonce?: string;
};
type Session = z.output<typeof authResponses.session>;
type Reply = { response: Response; body: unknown };
const openApiPaths = z.object({ paths: z.record(z.string(), z.unknown()) });
const dbUrl = integrationDatabaseUrl();
const runtimeUrl = process.env.TEST_RUNTIME_DATABASE_URL ?? dbUrl;
const proofs = new Map<string, Claims>();
const pool = new Pool({ connectionString: dbUrl });
const apps: { getUrl(): Promise<string>; close(): Promise<void> }[] = [];
const bases: string[] = [];

before(async () => {
  await applyMigrations(pool);
  await applyMigrations(pool);
  for (let worker = 0; worker < 2; worker++) {
    const app = await createApp({
      databaseUrl: runtimeUrl,
      secret: testKey,
      google: {
        async verify(proof: string) {
          return proofs.get(proof) ?? null;
        },
      },
    });
    apps.push(app);
    await app.listen(0, "127.0.0.1");
    bases.push(await app.getUrl());
  }
});

beforeEach(async () => {
  await pool.query(
    "TRUNCATE medical_notes, medical_note_tombstones, pet_weights, vaccinations, treatments, treatment_medications, care_occurrence_actions, care_occurrences, care_schedules, care_push_subscriptions, pets, auth_sessions, auth_rate_limits, accounts",
  );
  proofs.clear();
});

after(async () => {
  await Promise.all(apps.map((app) => app.close()));
  await pool.end();
});

async function call(
  method: string,
  path: string,
  data?: unknown,
  token?: string,
  worker = 0,
): Promise<Reply> {
  const response = await fetch(bases[worker] + "/api/v1" + path, {
    method,
    headers: {
      ...(data === undefined ? {} : { "content-type": "application/json" }),
      ...(token ? { authorization: "Bearer " + token } : {}),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(12000),
  });
  const body = response.status === 204 ? undefined : await response.json();
  return { response, body };
}

async function register(email: string): Promise<Session> {
  const result = await call("POST", "/auth/register", { email, password });
  assert.equal(result.response.status, 201);
  assert.equal(result.response.headers.get("cache-control"), "no-store");
  return authResponses.session.parse(result.body);
}

void test("concurrent direct password signup persists one account and one session across two apps", async () => {
  const email = fixtureEmail("one");
  const both = await Promise.all(
    [0, 1].map((worker) =>
      call(
        "POST",
        "/auth/register",
        {
          email: worker ? email.toUpperCase() : email,
          password: worker ? alternatePassword : password,
        },
        undefined,
        worker,
      ),
    ),
  );
  assert.deepEqual(
    both.map((result) => result.response.status).sort(),
    [201, 409],
  );
  const won = both.findIndex((result) => result.response.status === 201);
  const lost = 1 - won;
  assert.deepEqual(both[lost]!.body, { code: "AUTH_REGISTRATION_UNAVAILABLE" });
  const signed = authResponses.session.parse(both[won]!.body);
  assert.equal(signed.account.method, "password");
  assert.equal(signed.account.email, email);
  assert.match(signed.token, /^[A-Za-z0-9_-]{43}$/u);
  const account = await pool.query("SELECT password_hash FROM accounts");
  assert.equal(account.rowCount, 1);
  assert.match(account.rows[0].password_hash, /^scrypt-v1\$/u);
  const sessions = await pool.query("SELECT token_hash FROM auth_sessions");
  assert.equal(sessions.rowCount, 1);
  assert.notEqual(
    sessions.rows[0].token_hash.toString("base64url"),
    signed.token,
  );
  const started = await call("GET", "/account", undefined, signed.token, 1);
  assert.equal(started.response.status, 200);
  const authenticated = await call("POST", "/auth/login", {
    email: email.toUpperCase(),
    password: won ? alternatePassword : password,
  });
  assert.equal(authenticated.response.status, 200);
  const authenticatedSession = authResponses.session.parse(authenticated.body);
  assert.equal(authenticatedSession.account.id, signed.account.id);
  assert.notEqual(authenticatedSession.token, signed.token);
  const refused = await call("POST", "/auth/login", {
    email,
    password: lost ? alternatePassword : password,
  });
  const missing = await call("POST", "/auth/login", {
    email: fixtureEmail("absent"),
    password,
  });
  assert.equal(refused.response.status, 401);
  assert.deepEqual(refused.body, missing.body);
  assert.equal(
    (await call("POST", "/auth/logout", undefined, signed.token)).response
      .status,
    204,
  );
  assert.equal(
    (await call("GET", "/account", undefined, signed.token, 1)).response.status,
    401,
  );
  assert.equal(
    (await call("GET", "/account", undefined, authenticatedSession.token))
      .response.status,
    200,
  );
});

void test("registration has strict input, durable throttling and no old mail-code endpoints", async () => {
  const email = fixtureEmail("limited-register");
  assert.equal(
    (await call("POST", "/auth/register", { email, password: "weak" })).response
      .status,
    400,
  );
  for (const path of ["/auth/register/start", "/auth/register/confirm"]) {
    assert.equal(
      (await call("POST", path, { email, password })).response.status,
      404,
    );
  }
  assert.equal(
    (
      await call("POST", "/auth/register", {
        email,
        password,
        code: "synthetic",
      })
    ).response.status,
    400,
  );
  await register(email);
  for (let i = 0; i < 4; i++) {
    const duplicate = await call(
      "POST",
      "/auth/register",
      { email: email.toUpperCase(), password: alternatePassword },
      undefined,
      i % 2,
    );
    assert.equal(duplicate.response.status, 409);
    assert.deepEqual(duplicate.body, { code: "AUTH_REGISTRATION_UNAVAILABLE" });
  }
  const limited = await call(
    "POST",
    "/auth/register",
    { email, password },
    undefined,
    1,
  );
  assert.equal(limited.response.status, 429);
  assert.match(limited.response.headers.get("retry-after")!, /^[1-9][0-9]*$/u);
  assert.equal(
    (await call("POST", "/auth/login", { email, password })).response.status,
    200,
  );
  assert.equal(
    (await pool.query("SELECT count(*)::int AS count FROM accounts")).rows[0]
      .count,
    1,
  );
  const oldTable = await pool.query(
    "SELECT to_regclass('public.auth_registration') AS name",
  );
  assert.equal(oldTable.rows[0].name, null);
  const docs = await call("GET", "/openapi.json");
  const { paths } = openApiPaths.parse(docs.body);
  const registration = z
    .object({
      post: z.object({
        responses: z.object({ "201": z.object({ description: z.string() }) }),
      }),
    })
    .parse(paths["/auth/register"]);
  assert.equal(registration.post.responses[201].description, "Success");
  assert.equal(paths["/auth/register/start"], undefined);
  assert.equal(paths["/auth/register/confirm"], undefined);
});

void test("two owners, direct UUID isolation, repeat-create, repeat-login, actual password deletion", async () => {
  const a = await register(fixtureEmail("owner-a"));
  const b = await register(fixtureEmail("owner-b"));
  const pet = {
    id: randomUUID(),
    name: "Synthetic A",
    species: "cat",
    birthDate: "2026-09-05",
  };
  const second = { id: randomUUID(), name: "Synthetic B", species: "other" };
  const c = await call("POST", "/pets", pet, a.token);
  assert.equal(c.response.status, 201);
  assert.equal(
    (await call("POST", "/pets", pet, a.token, 1)).response.status,
    201,
  );
  assert.equal(
    (await call("POST", "/pets", second, a.token)).response.status,
    201,
  );
  assert.equal(
    (await call("POST", "/pets", { ...pet, name: "Different" }, a.token))
      .response.status,
    409,
  );
  assert.equal(
    (await call("POST", "/pets", { ...second, ownerId: b.account.id }, a.token))
      .response.status,
    400,
  );
  assert.equal(
    (
      await call(
        "POST",
        "/pets",
        { ...second, id: randomUUID(), birthDate: "2025-02-29" },
        a.token,
      )
    ).response.status,
    400,
  );
  assert.equal(
    petResponses.pets.parse(
      (await call("GET", "/pets", undefined, b.token)).body,
    ).length,
    0,
  );
  for (const method of ["GET", "PATCH", "DELETE"]) {
    const miss = await call(
      method,
      "/pets/" + pet.id,
      method === "PATCH" ? { name: "Foreign" } : undefined,
      b.token,
    );
    assert.equal(miss.response.status, 404);
    assert.deepEqual(miss.body, { code: "PET_NOT_FOUND" });
  }
  const changed = await call(
    "PATCH",
    "/pets/" + pet.id,
    { name: "Edited", birthDate: null },
    a.token,
  );
  assert.equal(changed.response.status, 200);
  const editedPet = petResponses.pet.parse(changed.body);
  assert.deepEqual(editedPet, {
    ...pet,
    name: "Edited",
    birthDate: null,
    createdAt: editedPet.createdAt,
    updatedAt: editedPet.updatedAt,
  });
  const again = await call("POST", "/auth/login", {
    email: a.account.email,
    password,
  });
  assert.equal(again.response.status, 200);
  const againSession = authResponses.session.parse(again.body);
  assert.equal(
    petResponses.pets.parse(
      (await call("GET", "/pets", undefined, againSession.token, 1)).body,
    ).length,
    2,
  );
  assert.equal(
    (
      await call(
        "DELETE",
        "/account",
        { method: "password", password: alternatePassword },
        a.token,
      )
    ).response.status,
    401,
  );
  assert.equal(
    (await call("DELETE", "/pets/" + second.id, undefined, a.token)).response
      .status,
    204,
  );
  assert.equal(
    (
      await call(
        "DELETE",
        "/account",
        { method: "password", password },
        a.token,
      )
    ).response.status,
    204,
  );
  const state = await pool.query(
    "SELECT (SELECT count(*)::int FROM accounts) accounts, (SELECT count(*)::int FROM pets) pets, (SELECT count(*)::int FROM auth_sessions) sessions",
  );
  assert.deepEqual(state.rows[0], { accounts: 1, pets: 0, sessions: 1 });
  assert.equal(
    (await call("GET", "/account", undefined, againSession.token)).response
      .status,
    401,
  );
  assert.equal(
    (await call("GET", "/account", undefined, b.token)).response.status,
    200,
  );
});

function proof(claims: Claims) {
  const token = randomBytes(32).toString("hex");
  proofs.set(token, claims);
  return token;
}

async function googleLogin(claims: Claims, worker = 0) {
  return call(
    "POST",
    "/auth/google",
    { idToken: proof(claims) },
    undefined,
    worker,
  );
}

for (const first of ["password", "google"] as const) {
  void test(
    "same apparent email keeps password and Google pets separate; first " +
      first,
    async () => {
      const email = fixtureEmail("overlap-" + first);
      const owner = { sub: "google-" + first, email };
      let local: Session;
      let google: Session;
      if (first === "google") {
        const signed = await googleLogin(owner);
        assert.equal(signed.response.status, 200);
        google = authResponses.session.parse(signed.body);
        assert.equal(
          (await call("POST", "/auth/login", { email, password })).response
            .status,
          401,
        );
        local = await register(email);
      } else {
        local = await register(email);
        const signed = await googleLogin(owner);
        assert.equal(signed.response.status, 200);
        google = authResponses.session.parse(signed.body);
      }
      assert.equal(google.account.email, local.account.email);
      assert.equal(google.account.method, "google");
      assert.equal(local.account.method, "password");
      assert.notEqual(google.account.id, local.account.id);
      const localPet = {
        id: randomUUID(),
        name: "Local synthetic",
        species: "cat",
      };
      const googlePet = {
        id: randomUUID(),
        name: "Google synthetic",
        species: "dog",
      };
      assert.equal(
        (await call("POST", "/pets", localPet, local.token)).response.status,
        201,
      );
      assert.equal(
        (await call("POST", "/pets", googlePet, google.token)).response.status,
        201,
      );
      assert.equal(
        (await call("GET", "/pets/" + localPet.id, undefined, google.token))
          .response.status,
        404,
      );
      assert.equal(
        (
          await call(
            "PATCH",
            "/pets/" + googlePet.id,
            { name: "Foreign" },
            local.token,
          )
        ).response.status,
        404,
      );
      const localAgain = await call("POST", "/auth/login", { email, password });
      const googleAgain = await googleLogin(
        { ...owner, email: fixtureEmail("changed") },
        1,
      );
      const localSession = authResponses.session.parse(localAgain.body);
      const googleSession = authResponses.session.parse(googleAgain.body);
      assert.equal(localSession.account.id, local.account.id);
      assert.equal(googleSession.account.id, google.account.id);
      assert.equal(
        petResponses.pets.parse(
          (await call("GET", "/pets", undefined, localSession.token)).body,
        ).length,
        1,
      );
      assert.equal(
        petResponses.pets.parse(
          (await call("GET", "/pets", undefined, googleSession.token)).body,
        ).length,
        1,
      );
      assert.equal(
        (
          await call(
            "DELETE",
            "/account",
            { method: "password", password },
            local.token,
          )
        ).response.status,
        204,
      );
      assert.equal(
        (await call("GET", "/account", undefined, localSession.token)).response
          .status,
        401,
      );
      assert.equal(
        (await call("GET", "/pets/" + googlePet.id, undefined, google.token))
          .response.status,
        200,
      );
    },
  );
}

void test("concurrent Google signup is unique by subject and delete needs a nonce for the same session", async () => {
  const email = fixtureEmail("google-direct");
  const claims = { sub: "subject-independent", email };
  const [first, second] = await Promise.all([
    googleLogin(claims),
    googleLogin(claims, 1),
  ]);
  assert.equal(first.response.status, 200);
  assert.equal(second.response.status, 200);
  const a = authResponses.session.parse(first.body);
  const b = authResponses.session.parse(second.body);
  assert.equal(a.account.id, b.account.id);
  assert.notEqual(a.token, b.token);
  const rows = await pool.query(
    "SELECT count(*)::int AS c FROM accounts WHERE auth_method='google'",
  );
  assert.equal(rows.rows[0].c, 1);
  const another = await googleLogin({
    sub: "different-subject-same-email",
    email,
  });
  assert.equal(another.response.status, 200);
  const anotherSession = authResponses.session.parse(another.body);
  assert.notEqual(anotherSession.account.id, a.account.id);

  const challenge = await call(
    "POST",
    "/auth/delete-challenge",
    undefined,
    a.token,
  );
  assert.equal(challenge.response.status, 201);
  const { nonce } = authResponses.challenge.parse(challenge.body);
  assert.match(nonce, /^[A-Za-z0-9_-]{43}$/u);
  const reauth = (input: Claims, token = a.token) =>
    call(
      "DELETE",
      "/account",
      { method: "google", idToken: proof(input) },
      token,
    );
  assert.equal((await reauth(claims)).response.status, 401);
  assert.equal(
    (
      await reauth({
        ...claims,
        sub: "different-subject-same-email",
        nonce,
      })
    ).response.status,
    401,
  );
  assert.equal(
    (await reauth({ ...claims, nonce }, b.token)).response.status,
    401,
  );
  assert.equal((await reauth({ ...claims, nonce })).response.status, 204);
  assert.equal(
    (await call("GET", "/account", undefined, b.token)).response.status,
    401,
  );
  assert.equal(
    (await call("GET", "/account", undefined, anotherSession.token)).response
      .status,
    200,
  );
});

void test("rate and expiration persist across instances; malformed input exposes no secret", async () => {
  const a = await register(fixtureEmail("expiry"));
  await pool.query(
    "UPDATE auth_sessions SET expires_at = clock_timestamp() - interval '1 second'",
  );
  assert.equal(
    (await call("GET", "/account", undefined, a.token, 1)).response.status,
    401,
  );
  const credential = {
    email: fixtureEmail("absent"),
    password: alternatePassword,
  };
  for (let i = 0; i < 8; i++) {
    const result = await call(
      "POST",
      "/auth/login",
      credential,
      undefined,
      i % 2,
    );
    assert.equal(result.response.status, 401);
  }
  const limited = await call("POST", "/auth/login", credential, undefined, 1);
  assert.equal(limited.response.status, 429);
  assert.match(limited.response.headers.get("retry-after")!, /^[1-9][0-9]*$/u);
  const privateText = "private synthetic marker";
  const bad = await call("POST", "/auth/login", {
    email: privateText,
    password,
    unexpected: privateText,
  });
  assert.equal(bad.response.status, 400);
  assert.deepEqual(bad.body, { code: "INVALID_INPUT" });
  assert.equal(JSON.stringify(bad.body).includes(privateText), false);
  const malformed = await fetch(bases[0] + "/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"private":"' + privateText,
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { code: "INVALID_INPUT" });
  assert.equal(malformed.headers.get("cache-control"), "no-store");
  const docs = await call("GET", "/openapi.json");
  assert.equal(docs.response.status, 200);
  const { paths } = openApiPaths.parse(docs.body);
  const accountRoute = z
    .object({
      delete: z.object({
        security: z.array(z.object({ session: z.array(z.string()) })),
      }),
    })
    .parse(paths["/account"]);
  assert.deepEqual(accountRoute.delete.security[0]?.session, []);
});

void test("account deletion serializes behind an existing write and cascades the committed profile", async () => {
  const a = await register(fixtureEmail("serialized-delete"));
  const connection = await pool.connect();
  const pendingPet = randomUUID();
  let response: Promise<Reply> | undefined;
  try {
    await connection.query("BEGIN");
    await connection.query("SELECT id FROM accounts WHERE id=$1 FOR SHARE", [
      a.account.id,
    ]);
    response = call(
      "DELETE",
      "/account",
      { method: "password", password },
      a.token,
      1,
    );
    let waiting = false;
    for (let attempt = 0; attempt < 120; attempt++) {
      const status = await pool.query<{ waiting: boolean }>(
        "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE application_name='basya-backend' AND wait_event_type='Lock' AND query LIKE '%FROM accounts WHERE id=$1 FOR UPDATE%') AS waiting",
      );
      if (status.rows[0]?.waiting) {
        waiting = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(waiting, true, "must observe actual database lock contention");
    await connection.query(
      "INSERT INTO pets (owner_id,id,name,species) VALUES ($1,$2,'Synthetic serialized pet','cat')",
      [a.account.id, pendingPet],
    );
    await connection.query("COMMIT");
    assert.equal((await response).response.status, 204);
  } finally {
    await connection.query("ROLLBACK");
    connection.release();
    await response?.catch(() => undefined);
  }
  assert.equal(
    (
      await pool.query("SELECT count(*)::int AS c FROM pets WHERE id=$1", [
        pendingPet,
      ])
    ).rows[0].c,
    0,
  );
  assert.equal(
    (await call("GET", "/pets", undefined, a.token)).response.status,
    401,
  );
});

void test("bounded auth cleanup retains live sessions and is repeat-safe", async () => {
  const account = await register(fixtureEmail("cleanup"));
  await pool.query(
    "INSERT INTO auth_rate_limits(bucket_key,hits,expires_at) SELECT decode(lpad(to_hex(i),64,'0'),'hex'),1,clock_timestamp()-interval '1 minute' FROM generate_series(1,501) i",
  );
  const { Database } = await import("../src/database/database.js");
  const { cleanupExpired } = await import("../src/database/cleanup.js");
  const db = new Database(runtimeUrl);
  try {
    assert.equal(await cleanupExpired(db), 500);
    assert.equal(await cleanupExpired(db), 1);
    assert.equal(await cleanupExpired(db), 0);
  } finally {
    await db.close();
  }
  assert.equal(
    (await call("GET", "/account", undefined, account.token)).response.status,
    200,
  );
});
