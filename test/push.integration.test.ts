import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { Pool } from "pg";
import { z } from "zod";

import { createApp } from "../src/app.js";
import { authResponses } from "../src/auth/contracts.js";
import { CareReminderRunner } from "../src/care/reminders.js";
import { Database } from "../src/database/database.js";
import { applyMigrations } from "../src/database/migrate.js";
import { pushReference } from "../src/push/contracts.js";
import { bindCarePush } from "../src/push/reminder-sender.js";
import type { WebPushResult, WebPushTransport } from "../src/push/transport.js";
import {
  fixtureEmail,
  integrationDatabaseUrl,
  password,
  testKey,
} from "./fixtures.js";

const databaseUrl = integrationDatabaseUrl();
const runtimeUrl = process.env.TEST_RUNTIME_DATABASE_URL ?? databaseUrl;
const pool = new Pool({ connectionString: databaseUrl });
const workerDb = new Database(runtimeUrl);
const apps: Awaited<ReturnType<typeof createApp>>[] = [];
const urls: string[] = [];
const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
let now = new Date(day + "T06:00:00Z");
const point = () =>
  createECDH("prime256v1").generateKeys().toString("base64url");
const configKey = point();
const device = () => ({
  endpoint: "https://fcm.googleapis.com/fcm/send/synthetic-" + randomUUID(),
  expiresAt: null,
  keys: { p256dh: point(), auth: randomBytes(16).toString("base64url") },
});

before(async () => {
  await applyMigrations(pool);
  for (const pushPublicKey of [configKey, null]) {
    const app = await createApp({
      databaseUrl: runtimeUrl,
      secret: testKey,
      pushPublicKey,
      google: { verify: () => Promise.resolve(null) },
      careClock: () => Promise.resolve(now),
    });
    apps.push(app);
    await app.listen(0, "127.0.0.1");
    urls.push(await app.getUrl());
  }
});
beforeEach(async () => {
  await pool.query(
    "TRUNCATE medical_notes, medical_note_tombstones, pet_weights, vaccinations, treatments, treatment_medications, care_occurrence_actions, accounts,pets,care_schedules,care_occurrences,care_push_subscriptions,auth_rate_limits,auth_sessions",
  );
  now = new Date(day + "T06:00:00Z");
});
after(async () => {
  await Promise.all(apps.map((app) => app.close()));
  await workerDb.close();
  await pool.end();
});

async function call(
  method: string,
  path: string,
  token?: string,
  data?: unknown,
  which = 0,
) {
  const response = await fetch(urls[which] + "/api/v1" + path, {
    method,
    headers: {
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...(data === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    signal: AbortSignal.timeout(8000),
  });
  return {
    status: response.status,
    cache: response.headers.get("cache-control"),
    body:
      response.status === 204
        ? null
        : await (response.json() as Promise<unknown>),
  };
}

async function owner(name: string) {
  const email = fixtureEmail(name);
  const registered = await call("POST", "/auth/register", undefined, {
    email,
    password,
  });
  assert.equal(registered.status, 201);
  const { account, token } = authResponses.session.parse(registered.body);
  return { id: account.id, email, token };
}
async function subscribe(
  token: string,
  input: ReturnType<typeof device>,
  replace?: z.infer<typeof pushReference>,
) {
  const reply = await call("PUT", "/account/push/subscription", token, {
    ...input,
    ...(replace ? { replace } : {}),
  });
  assert.equal(reply.status, 200);
  return pushReference.parse(reply.body);
}
const tick = (send: WebPushTransport["send"]) =>
  new CareReminderRunner(workerDb, bindCarePush(workerDb, { send }), () =>
    Promise.resolve(now),
  ).tick();

async function schedule(
  token: string,
  title = "Synthetic private care",
  time = "09:00",
) {
  const petId = randomUUID();
  assert.equal(
    (
      await call("POST", "/pets", token, {
        id: petId,
        name: "Synthetic private pet",
        species: "cat",
      })
    ).status,
    201,
  );
  const scheduled = await call(
    "POST",
    "/pets/" + petId + "/care/schedules",
    token,
    {
      id: randomUUID(),
      title,
      kind: "medication",
      timeZone: "UTC",
      startsOn: day,
      recurrence: { kind: "once", times: [time] },
      remind: true,
    },
  );
  assert.equal(scheduled.status, 201);
  return z.object({ id: z.uuid() }).parse(scheduled.body).id;
}
const due = () => {
  now = new Date(day + "T09:00:04Z");
};

void test("push exposes no destination, starts dark, and rejects unauthenticated enrollment", async () => {
  const a = await owner("push-dark");
  const config = await call(
    "GET",
    "/account/push/config",
    a.token,
    undefined,
    1,
  );
  assert.deepEqual(config, {
    status: 200,
    cache: "no-store",
    body: { enabled: false, publicKey: null },
  });
  assert.equal((await call("GET", "/account/push/config")).status, 401);
  assert.equal(
    (await call("PUT", "/account/push/subscription", undefined, device()))
      .status,
    401,
  );
  const denied = await call(
    "PUT",
    "/account/push/subscription",
    a.token,
    device(),
    1,
  );
  assert.equal(denied.status, 503);
  assert.deepEqual(denied.body, { code: "PUSH_DISABLED" });
  assert.deepEqual((await call("GET", "/account/push/config", a.token)).body, {
    enabled: true,
    publicKey: configKey,
  });
  const active = await subscribe(a.token, device());
  const listed = await call("POST", "/account/push/status", a.token, {
    endpoint: null,
  });
  assert.deepEqual(listed, {
    status: 200,
    cache: "no-store",
    body: { state: "other-device", subscription: active },
  });
});

void test("a confirmed replace can win once, and a foreign account cannot take a browser endpoint", async () => {
  const a = await owner("push-owner");
  const b = await owner("push-other");
  const browser = device();
  const ref = await subscribe(a.token, browser);
  assert.deepEqual(await subscribe(a.token, browser), ref);
  const cross = await call(
    "PUT",
    "/account/push/subscription",
    b.token,
    browser,
  );
  assert.deepEqual(cross.body, { code: "PUSH_DEVICE_CONFLICT" });
  const notConfirmed = await call(
    "PUT",
    "/account/push/subscription",
    a.token,
    device(),
  );
  assert.deepEqual(notConfirmed.body, { code: "PUSH_REPLACE_REQUIRED" });
  const results = await Promise.all(
    [device(), device()].map((input) =>
      call("PUT", "/account/push/subscription", a.token, {
        ...input,
        replace: ref,
      }),
    ),
  );
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
  assert.deepEqual(results.find(({ status }) => status === 409)?.body, {
    code: "PUSH_REPLACE_CHANGED",
  });
  const current = pushReference.parse(
    results.find(({ status }) => status === 200)?.body,
  );
  await call("DELETE", "/account/push/subscription", b.token, current);
  assert.deepEqual(
    (await call("POST", "/account/push/status", a.token, { endpoint: null }))
      .body,
    { state: "other-device", subscription: current },
  );
  assert.deepEqual(
    (await call("PUT", "/account/push/subscription", b.token, browser)).body,
    { code: "PUSH_DEVICE_CONFLICT" },
  );
});

void test("old-session logout cannot revoke a replacement, matching logout seals secrets", async () => {
  const a = await owner("push-logout");
  const first = await subscribe(a.token, device());
  const login = await call("POST", "/auth/login", undefined, {
    email: a.email,
    password,
  });
  const { token: fresh } = authResponses.session.parse(login.body);
  const nextDevice = device();
  const replacement = await subscribe(fresh, nextDevice, first);
  assert.equal(
    (await call("POST", "/auth/logout", a.token, { push: first })).status,
    204,
  );
  assert.deepEqual(
    (
      await call("POST", "/account/push/status", fresh, {
        endpoint: nextDevice.endpoint,
      })
    ).body,
    { state: "active", subscription: replacement },
  );
  assert.equal((await call("POST", "/auth/logout", fresh)).status, 204);
  const cleared = await pool.query(
    "SELECT endpoint,p256dh,auth_secret,session_hash FROM care_push_subscriptions ORDER BY id",
  );
  assert.deepEqual(
    cleared.rows,
    [1, 2].map(() => ({
      endpoint: null,
      p256dh: null,
      auth_secret: null,
      session_hash: null,
    })),
  );
});

void test("signing out an independent login does not remove this account's enabled browser", async () => {
  const a = await owner("push-two-sessions");
  const browser = device();
  const current = await subscribe(a.token, browser);
  const login = await call("POST", "/auth/login", undefined, {
    email: a.email,
    password,
  });
  assert.equal(login.status, 200);
  const { token: second } = authResponses.session.parse(login.body);
  const logout = await call("POST", "/auth/logout", second, { push: current });
  assert.equal(logout.status, 204);
  assert.equal((await call("GET", "/account", second)).status, 401);
  assert.deepEqual(
    (
      await call("POST", "/account/push/status", a.token, {
        endpoint: browser.endpoint,
      })
    ).body,
    { state: "active", subscription: current },
  );
});

void test("enrollment waits for session removal and cannot retain a device after it commits", async () => {
  const a = await owner("push-session-removed");
  const janitor = await pool.connect();
  let pending: ReturnType<typeof call> | undefined;
  try {
    await janitor.query("BEGIN");
    const { rows: janitorRows } = await janitor.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid",
    );
    const janitorPid = janitorRows[0]!.pid;
    await janitor.query("DELETE FROM auth_sessions WHERE account_id=$1", [
      a.id,
    ]);
    pending = call("PUT", "/account/push/subscription", a.token, device());
    const deadline = Date.now() + 3000;
    let waitsForSession = false;
    while (!waitsForSession && Date.now() < deadline) {
      const { rows } = await pool.query<{ blocked: boolean }>(
        "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked",
        [janitorPid],
      );
      waitsForSession = rows[0]!.blocked;
      if (!waitsForSession) await pause(12);
    }
    assert(
      waitsForSession,
      "enrollment must serialize behind the session removal",
    );
    await janitor.query("COMMIT");
    assert.equal((await pending).status, 401);
    assert.equal(
      (
        await pool.query(
          "SELECT id FROM care_push_subscriptions WHERE owner_id=$1",
          [a.id],
        )
      ).rowCount,
      0,
    );
  } finally {
    await janitor.query("ROLLBACK");
    janitor.release();
    await pending?.catch(() => {});
  }
});

void test("two workers attempt only once; a known refusal retry never follows a replacement", async () => {
  const a = await owner("push-retry");
  const firstDevice = device();
  const first = await subscribe(a.token, firstDevice);
  const item = await schedule(a.token);
  due();
  const targets: string[] = [];
  const send: WebPushTransport["send"] = (target, ttl) => {
    targets.push(target.endpoint);
    assert(ttl > 0 && ttl < 1800);
    return Promise.resolve("retryable-rejected");
  };
  await Promise.all([tick(send), tick(send)]);
  assert.deepEqual(targets, [firstDevice.endpoint]);
  const state = () =>
    pool.query(
      "SELECT reminder_state,reminder_attempt,push_subscription_id FROM care_occurrences WHERE schedule_id=$1",
      [item],
    );
  assert.deepEqual((await state()).rows, [
    {
      reminder_state: "pending",
      reminder_attempt: 1,
      push_subscription_id: first.id,
    },
  ]);
  await subscribe(a.token, device(), first);
  now = new Date(day + "T09:03:05Z");
  await tick(send);
  assert.deepEqual(targets, [firstDevice.endpoint]);
  assert.deepEqual((await state()).rows, [
    {
      reminder_state: "stopped",
      reminder_attempt: 1,
      push_subscription_id: first.id,
    },
  ]);
});

void test("an expired reply from an older in-flight generation cannot revoke refreshed keys", async () => {
  const a = await owner("push-renewal");
  const native = device();
  const old = await subscribe(a.token, native);
  await schedule(a.token);
  due();
  let reached!: () => void;
  const ready = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let respond!: (result: WebPushResult) => void;
  const provider = new Promise<WebPushResult>((resolve) => {
    respond = resolve;
  });
  const pending = tick(() => {
    reached();
    return provider;
  });
  await Promise.race([
    ready,
    pending.then(() => {
      throw new Error("No fake provider attempt");
    }),
  ]);
  let latest;
  try {
    latest = await subscribe(a.token, {
      ...native,
      keys: { ...native.keys, p256dh: point() },
    });
  } finally {
    respond("endpoint-expired");
  }
  await pending;
  assert.equal(latest.id, old.id);
  assert.equal(latest.version, old.version + 1);
  assert.deepEqual(
    (
      await call("POST", "/account/push/status", a.token, {
        endpoint: native.endpoint,
      })
    ).body,
    { state: "active", subscription: latest },
  );
});

void test("cancellation and account deletion prevent later provider calls and purge private binding", async () => {
  const a = await owner("push-delete");
  await subscribe(a.token, device());
  const cancelled = await schedule(a.token);
  const pets = z
    .array(z.object({ id: z.uuid() }))
    .parse((await call("GET", "/pets", a.token)).body);
  const path =
    "/pets/" + pets[0]!.id + "/care/schedules/" + cancelled + "/cancel";
  assert.equal(
    (await call("POST", path, a.token, { expectedVersion: 1 })).status,
    200,
  );
  due();
  const fake: WebPushTransport["send"] = () => {
    throw new Error("Provider must not be called");
  };
  assert.equal(await tick(fake), 0);
  assert.equal(
    (
      await call("DELETE", "/account", a.token, {
        method: "password",
        password,
      })
    ).status,
    204,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT id FROM care_push_subscriptions WHERE owner_id=$1",
        [a.id],
      )
    ).rowCount,
    0,
  );
  assert.equal(await tick(fake), 0);
});

void test("does not backfill a due reminder at opt-in or repeat an unknown provider result", async () => {
  const a = await owner("push-no-catchup");
  const earlier = await schedule(a.token);
  const later = await schedule(a.token, "Another private note", "10:00");
  const target = await subscribe(a.token, device());
  await pool.query(
    "UPDATE care_push_subscriptions SET enabled_at=$2 WHERE id=$1",
    [target.id, new Date(day + "T09:30:00Z")],
  );
  const states = () =>
    pool.query<{
      schedule_id: string;
      reminder_state: string;
      reminder_attempt: number;
    }>(
      "SELECT schedule_id,reminder_state,reminder_attempt FROM care_occurrences ORDER BY scheduled_at",
    );
  let attempts = 0;
  const unknown: WebPushTransport["send"] = () => {
    attempts++;
    return Promise.resolve("unknown");
  };
  now = new Date(day + "T09:31:00Z");
  assert.equal(await tick(unknown), 0);
  now = new Date(day + "T10:00:05Z");
  assert.equal(await tick(unknown), 1);
  now = new Date(day + "T10:16:00Z");
  assert.equal(await tick(unknown), 0);
  assert.equal(attempts, 1);
  assert.deepEqual((await states()).rows, [
    { schedule_id: earlier, reminder_state: "stopped", reminder_attempt: 0 },
    { schedule_id: later, reminder_state: "stopped", reminder_attempt: 1 },
  ]);
});
