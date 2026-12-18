import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../src/app.js";
import { applyMigrations } from "../src/database/migrate.js";
import {
  fixtureEmail,
  integrationDatabaseUrl,
  password,
  testKey,
} from "./fixtures.js";

const databaseUrl = integrationDatabaseUrl();
const runtimeUrl = process.env.TEST_RUNTIME_DATABASE_URL ?? databaseUrl;
const pool = new Pool({ connectionString: databaseUrl });
const apps: Awaited<ReturnType<typeof createApp>>[] = [];
const bases: string[] = [];
let now = new Date("2027-03-27T00:00:00Z");

before(async () => {
  await applyMigrations(pool);
  for (let i = 0; i < 2; i++) {
    const options = {
      databaseUrl: runtimeUrl,
      secret: testKey,
      google: {
        async verify() {
          return null;
        },
      },
      careClock: async () => now,
    };
    const app = await createApp(options);
    apps.push(app);
    await app.listen(0, "127.0.0.1");
    bases.push(await app.getUrl());
  }
});
beforeEach(async () => {
  await pool.query(
    "TRUNCATE pets,auth_sessions,auth_rate_limits,accounts CASCADE",
  );
  now = new Date("2027-03-27T00:00:00Z");
});
after(async () => {
  await Promise.all(apps.map((app) => app.close()));
  await pool.end();
});

interface Occurrence {
  id: string;
  scheduleId: string;
  status: string;
  localDate: string;
  localTime: string;
  scheduledAt: string;
  markedAt: string | null;
  overdue: boolean;
  title: string;
}

async function call(
  method: string,
  path: string,
  token?: string,
  data?: unknown,
  worker = 0,
) {
  const response = await fetch(bases[worker] + "/api/v1" + path, {
    method,
    headers: {
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...(data === undefined ? {} : { "content-type": "application/json" }),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(12000),
  });
  return {
    status: response.status,
    body: response.status === 204 ? undefined : await response.json(),
  };
}

async function owner(label: string) {
  const auth = await call("POST", "/auth/register", undefined, {
    email: fixtureEmail(label),
    password,
  });
  assert.equal(auth.status, 201);
  const token = auth.body.token as string;
  const parentId = auth.body.account.id as string;
  const petId = randomUUID();
  assert.equal(
    (
      await call("POST", "/pets", token, {
        id: petId,
        name: "Synthetic care pet",
        species: "cat",
      })
    ).status,
    201,
  );
  return { token, petId, parentId, path: "/pets/" + petId + "/care" };
}
type Owner = Awaited<ReturnType<typeof owner>>;
const schedule = (overrides: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  title: "Synthetic care",
  kind: "medication",
  timeZone: "Europe/Berlin",
  startsOn: "2027-03-27",
  endsOn: "2027-03-29",
  recurrence: { kind: "daily", times: ["02:30", "08:00"] },
  remind: false,
  ...overrides,
});
async function calendar(
  o: Owner,
  from: string,
  to: string,
  timeZone = "Europe/Berlin",
) {
  const response = await call(
    "GET",
    o.path + "/occurrences?" + new URLSearchParams({ from, to, timeZone }),
    o.token,
  );
  assert.equal(response.status, 200);
  return response.body as { items: Occurrence[]; nextCursor: string | null };
}

void test("real wall time handles spring gap and inclusive end; recurrence IDs are stable", async () => {
  const o = await owner("spring");
  const draft = schedule();
  const created = await call("POST", o.path + "/schedules", o.token, draft);
  assert.equal(created.status, 201);
  assert.equal(created.body.version, 1);
  assert.equal(
    (await call("POST", o.path + "/schedules", o.token, draft, 1)).status,
    201,
  );
  const result = await calendar(o, "2027-03-27", "2027-03-30");
  assert.deepEqual(
    result.items.map((item) => item.localDate + " " + item.localTime),
    [
      "2027-03-27 02:30",
      "2027-03-27 08:00",
      "2027-03-28 08:00",
      "2027-03-29 02:30",
      "2027-03-29 08:00",
    ],
  );
  assert.equal(result.items[0]?.scheduledAt, "2027-03-27T01:30:00.000Z");
  assert.equal(result.items[2]?.scheduledAt, "2027-03-28T06:00:00.000Z");
  assert.deepEqual(
    (await calendar(o, "2027-03-27", "2027-03-30")).items,
    result.items,
  );
  assert.equal(result.nextCursor, null);
});

void test("fall clock repetition is one later occurrence; weekly ISO days and invalid dates are exact", async () => {
  now = new Date("2027-10-30T00:00:00Z");
  const o = await owner("fall");
  const one = schedule({
    startsOn: "2027-10-31",
    endsOn: null,
    recurrence: { kind: "once", times: ["02:30"] },
  });
  assert.equal(
    (await call("POST", o.path + "/schedules", o.token, one)).status,
    201,
  );
  const weekly = schedule({
    startsOn: "2027-10-30",
    endsOn: "2027-11-04",
    recurrence: { kind: "weekly", weekdays: [3, 1], times: ["08:00"] },
  });
  assert.equal(
    (await call("POST", o.path + "/schedules", o.token, weekly)).status,
    201,
  );
  const { items } = await calendar(o, "2027-10-30", "2027-11-05");
  assert.deepEqual(
    items.map(({ scheduledAt }) => scheduledAt),
    [
      "2027-10-31T01:30:00.000Z",
      "2027-11-01T07:00:00.000Z",
      "2027-11-03T07:00:00.000Z",
    ],
  );
  for (const extra of [
    { timeZone: "Unknown/Place" },
    { startsOn: "2027-02-29" },
    { recurrence: { kind: "daily", times: ["08:00", "08:00"] } },
  ]) {
    assert.equal(
      (
        await call("POST", o.path + "/schedules", o.token, {
          ...weekly,
          id: randomUUID(),
          ...extra,
        })
      ).status,
      400,
    );
  }
  assert.equal(
    (
      await call(
        "GET",
        o.path + "/occurrences?from=2027-09-01&to=2027-11-05&timeZone=UTC",
        o.token,
      )
    ).status,
    400,
  );
});

void test("mark races are idempotent; timezone edit and cancellation preserve historical events", async () => {
  const o = await owner("edit");
  const input = schedule({
    timeZone: "UTC",
    endsOn: "2027-03-28",
    recurrence: { kind: "daily", times: ["09:00", "12:00"] },
  });
  assert.equal(
    (await call("POST", o.path + "/schedules", o.token, input)).status,
    201,
  );
  const initial = await calendar(o, "2027-03-27", "2027-03-28", "UTC");
  const [early, later] = initial.items;
  assert.ok(early && later);
  now = new Date("2027-03-27T10:00:00Z");
  const markPath = o.path + "/occurrences/" + early.id + "/outcome";
  const states = await Promise.all(
    [0, 1].map((worker) =>
      call("PUT", markPath, o.token, { status: "done" }, worker),
    ),
  );
  assert.deepEqual(
    states.map((x) => x.status),
    [200, 200],
  );
  assert.deepEqual(states[0]?.body, states[1]?.body);
  assert.equal(states[0]?.body.markedAt, "2027-03-27T10:00:00.000Z");
  assert.equal(
    (await call("PUT", markPath, o.token, { status: "skipped" })).status,
    409,
  );
  const { id, ...change } = input;
  const changed = await call("PUT", o.path + "/schedules/" + id, o.token, {
    ...change,
    expectedVersion: 1,
    timeZone: "Europe/Berlin",
    recurrence: { kind: "daily", times: ["14:00"] },
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.version, 2);
  assert.equal(
    (
      await call("PUT", o.path + "/schedules/" + id, o.token, {
        ...change,
        expectedVersion: 1,
      })
    ).status,
    409,
  );
  const afterEdit = await calendar(o, "2027-03-27", "2027-03-28", "UTC");
  assert.deepEqual(
    afterEdit.items.map((x) => x.scheduledAt),
    [
      "2027-03-27T09:00:00.000Z",
      "2027-03-27T13:00:00.000Z",
      "2027-03-28T12:00:00.000Z",
    ],
  );
  assert.equal(afterEdit.items[0]?.id, early.id);
  assert.equal(
    afterEdit.items.some((x) => x.id === later.id),
    false,
  );
  assert.equal(
    (
      await call("POST", o.path + "/schedules/" + id + "/cancel", o.token, {
        expectedVersion: 2,
      })
    ).status,
    200,
  );
  assert.deepEqual(
    (await calendar(o, "2027-03-27", "2027-03-28", "UTC")).items,
    [afterEdit.items[0]],
  );
});

void test("owner-scoped writes and explicit skipped doses never become given or a catch-up", async () => {
  const a = await owner("local");
  const b = await owner("other");
  const item = schedule({
    timeZone: "UTC",
    endsOn: null,
    recurrence: { kind: "once", times: ["09:00"] },
  });
  assert.equal(
    (await call("POST", a.path + "/schedules", a.token, item)).status,
    201,
  );
  const found = (await calendar(a, "2027-03-27", "2027-03-29", "UTC"))
    .items[0]!;
  now = new Date("2027-03-27T10:00:00Z");
  const old = (await calendar(a, "2027-03-27", "2027-03-29", "UTC")).items[0]!;
  assert.equal(old.overdue, true);
  assert.equal(old.status, "pending");
  const target = a.path + "/occurrences/" + found.id + "/outcome";
  assert.equal(
    (await call("PUT", target, b.token, { status: "done" })).status,
    404,
  );
  assert.equal(
    (
      await call(
        "PUT",
        b.path + "/occurrences/" + found.id + "/outcome",
        b.token,
        { status: "done" },
      )
    ).status,
    404,
  );
  assert.equal((await call("GET", a.path + "/schedules", b.token)).status, 404);
  assert.equal(
    (
      await call(
        "POST",
        a.path + "/schedules/" + item.id + "/cancel",
        b.token,
        { expectedVersion: 1 },
      )
    ).status,
    404,
  );
  const skipped = await call("PUT", target, a.token, { status: "skipped" });
  assert.equal(skipped.status, 200);
  assert.equal(skipped.body.status, "skipped");
  assert.equal(skipped.body.overdue, false);
  assert.deepEqual(
    (await calendar(a, "2027-03-27", "2027-03-29", "UTC")).items,
    [skipped.body],
  );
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
        "SELECT count(*)::int AS n FROM care_occurrences WHERE owner_id=$1",
        [a.parentId],
      )
    ).rows[0].n,
    0,
  );
});

async function notificationSchedule(o: Owner, time = "09:00") {
  const input = schedule({
    timeZone: "UTC",
    endsOn: null,
    recurrence: { kind: "once", times: [time] },
    remind: true,
  });
  const created = await call("POST", o.path + "/schedules", o.token, input);
  assert.equal(created.status, 201);
  return input.id;
}

void test("reminders default to inert; independent runners reserve a private reminder only once", async () => {
  const o = await owner("notify");
  await notificationSchedule(o);
  const { Database } = await import("../src/database/database.js");
  const { CareReminderRunner } = await import("../src/care/reminders.js");
  const db1 = new Database(runtimeUrl);
  const db2 = new Database(runtimeUrl);
  now = new Date("2027-03-27T09:00:00Z");
  const calls: unknown[] = [];
  try {
    const disabled = new CareReminderRunner(db1, undefined, async () => now);
    assert.equal(await disabled.tick(), 0);
    assert.equal(
      (await pool.query("SELECT reminder_attempt FROM care_occurrences"))
        .rows[0].reminder_attempt,
      0,
    );
    const sender = {
      async send(payload: unknown) {
        calls.push(payload);
        return "accepted" as const;
      },
    };
    const one = new CareReminderRunner(db1, sender, async () => now);
    const two = new CareReminderRunner(db2, sender, async () => now);
    assert.deepEqual(
      (await Promise.all([one.tick(), two.tick()])).sort(),
      [0, 1],
    );
    assert.equal(calls.length, 1);
    const item = (await calendar(o, "2027-03-27", "2027-03-27", "UTC"))
      .items[0]!;
    assert.deepEqual(calls[0], {
      ownerId: o.parentId,
      petId: o.petId,
      occurrenceId: item.id,
      kind: "care",
    });
    assert.equal(await two.tick(), 0);
    assert.deepEqual(
      (
        await pool.query(
          "SELECT reminder_state,reminder_attempt, status FROM care_occurrences",
        )
      ).rows,
      [{ reminder_state: "sent", reminder_attempt: 1, status: "pending" }],
    );
  } finally {
    await Promise.all([db1.close(), db2.close()]);
  }
});

void test("only definite rejection retries, bounded to three; cancellation and a course end close unsent reminders", async () => {
  const o = await owner("retry");
  const due = await notificationSchedule(o);
  const canceled = await notificationSchedule(o, "10:00");
  const end = await notificationSchedule(o, "23:59");
  const { Database } = await import("../src/database/database.js");
  const { CareReminderRunner } = await import("../src/care/reminders.js");
  const db = new Database(runtimeUrl);
  const sent: string[] = [];
  const runner = new CareReminderRunner(
    db,
    {
      async send(payload) {
        sent.push(payload.occurrenceId);
        return "retryable-rejected";
      },
    },
    async () => now,
  );
  try {
    now = new Date("2027-03-27T09:00:00Z");
    assert.equal(await runner.tick(), 1);
    now = new Date("2027-03-27T09:01:59Z");
    assert.equal(await runner.tick(), 0);
    now = new Date("2027-03-27T09:02:00Z");
    assert.equal(await runner.tick(), 1);
    now = new Date("2027-03-27T09:07:00Z");
    assert.equal(await runner.tick(), 1);
    now = new Date("2027-03-27T09:17:00Z");
    assert.equal(await runner.tick(), 0);
    assert.equal(sent.length, 3);
    assert.equal(new Set(sent).size, 1);
    assert.deepEqual(
      (
        await pool.query(
          "SELECT reminder_state,reminder_attempt FROM care_occurrences WHERE schedule_id=$1",
          [due],
        )
      ).rows,
      [{ reminder_state: "stopped", reminder_attempt: 3 }],
    );
    now = new Date("2027-03-27T10:01:00Z");
    assert.equal(
      (
        await call(
          "POST",
          o.path + "/schedules/" + canceled + "/cancel",
          o.token,
          { expectedVersion: 1 },
        )
      ).status,
      200,
    );
    assert.equal(await runner.tick(), 0);
    const former = (
      await calendar(o, "2027-03-27", "2027-03-27", "UTC")
    ).items.find((item) => item.scheduleId === canceled);
    assert.equal(former?.status, "pending");
    now = new Date("2027-03-27T23:59:00Z");
    assert.equal(await runner.tick(), 1);
    now = new Date("2027-03-28T00:02:00Z");
    assert.equal(await runner.tick(), 0);
    assert.deepEqual(
      (
        await pool.query(
          "SELECT reminder_state,reminder_attempt FROM care_occurrences WHERE schedule_id=$1",
          [end],
        )
      ).rows,
      [{ reminder_state: "stopped", reminder_attempt: 1 }],
    );
  } finally {
    await db.close();
  }
});

void test("lost sender acknowledgment never starts a second delivery or marks care done", async () => {
  const o = await owner("uncertainty");
  await notificationSchedule(o);
  now = new Date("2027-03-27T09:00:00Z");
  const { Database } = await import("../src/database/database.js");
  const { CareReminderRunner } = await import("../src/care/reminders.js");
  const db = new Database(runtimeUrl);
  let calls = 0;
  let release!: (result: "unknown") => void;
  let signalEntered!: () => void;
  const pending = new Promise<"unknown">((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    signalEntered = resolve;
  });
  const runner = new CareReminderRunner(
    db,
    {
      async send() {
        calls++;
        signalEntered();
        return pending;
      },
    },
    async () => now,
  );
  const delivering = runner.tick();
  try {
    const signal = AbortSignal.timeout(4000);
    await new Promise<void>((resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => reject(new Error("Runner never reserved synthetic reminder")),
        { once: true },
      );
      void delivering.then(
        () => reject(new Error("Runner did not start synthetic delivery")),
        reject,
      );
      void entered.then(resolve, reject);
    });
    assert.equal(await runner.tick(), 0);
    now = new Date("2027-03-27T09:01:01Z");
    assert.equal(await runner.tick(), 0);
    release("unknown");
    assert.equal(await delivering, 1);
    assert.equal(calls, 1);
    assert.deepEqual(
      (
        await pool.query(
          "SELECT reminder_state,reminder_attempt,status FROM care_occurrences",
        )
      ).rows,
      [{ reminder_state: "stopped", reminder_attempt: 1, status: "pending" }],
    );
  } finally {
    release("unknown");
    await delivering.catch(() => undefined);
    await db.close();
  }
});

void test("rolling bounded SQL extends a repeating schedule without replacing existing occurrences", async () => {
  const o = await owner("extend");
  const repeating = schedule({
    timeZone: "UTC",
    endsOn: null,
    recurrence: { kind: "daily", times: ["09:00"] },
  });
  assert.equal(
    (await call("POST", o.path + "/schedules", o.token, repeating)).status,
    201,
  );
  const before = await pool.query("SELECT id FROM care_occurrences");
  assert.equal(before.rowCount, 61);
  now = new Date("2027-03-28T00:00:00Z");
  const { Database } = await import("../src/database/database.js");
  const { extendCareSchedules } = await import("../src/care/materialize.js");
  const db = new Database(runtimeUrl);
  try {
    assert.equal(await extendCareSchedules(db, async () => now), 1);
    assert.equal(await extendCareSchedules(db, async () => now), 0);
  } finally {
    await db.close();
  }
  const after = await pool.query("SELECT id FROM care_occurrences");
  assert.equal(after.rowCount, 62);
  const keys = new Set(after.rows.map((row) => row.id));
  assert.ok(before.rows.every((row) => keys.has(row.id)));
});

void test("calendar cursor is bounded, deterministic and never crosses a pet's scope", async () => {
  const a = await owner("page");
  const b = await owner("page-other");
  const same = schedule({
    timeZone: "UTC",
    endsOn: null,
    recurrence: {
      kind: "daily",
      times: [
        "01:00",
        "02:00",
        "03:00",
        "04:00",
        "05:00",
        "06:00",
        "07:00",
        "08:00",
      ],
    },
  });
  for (const o of [a, b]) {
    assert.equal(
      (await call("POST", o.path + "/schedules", o.token, same)).status,
      201,
    );
  }
  const first = await calendar(a, "2027-03-27", "2027-04-25", "UTC");
  assert.equal(first.items.length, 200);
  assert.ok(first.nextCursor);
  const dates = {
    from: "2027-03-27",
    to: "2027-04-25",
    timeZone: "UTC",
    after: first.nextCursor,
  };
  const next = await call(
    "GET",
    a.path + "/occurrences?" + new URLSearchParams(dates),
    a.token,
  );
  assert.equal(next.status, 200);
  assert.equal(next.body.items.length, 40);
  assert.equal(next.body.nextCursor, null);
  const aIds = new Set(
    [...first.items, ...(next.body.items as Occurrence[])].map(
      (item) => item.id,
    ),
  );
  assert.equal(aIds.size, 240);
  const other = await call(
    "GET",
    b.path + "/occurrences?" + new URLSearchParams(dates),
    b.token,
  );
  assert.equal(other.status, 200);
  assert.equal(
    (other.body.items as Occurrence[]).some((item) => aIds.has(item.id)),
    false,
  );
  assert.equal(
    (
      await call(
        "GET",
        a.path +
          "/occurrences?" +
          new URLSearchParams({ ...dates, after: "wrong" }),
        a.token,
      )
    ).status,
    400,
  );
  const open = await call("GET", "/openapi.json");
  const parameters = open.body.paths["/pets/{petId}/care/occurrences"].get
    .parameters as Array<{ name: string; required: boolean }>;
  assert.deepEqual(
    parameters.map((param) => param.name),
    ["petId", "from", "to", "timeZone", "after", "details", "kind", "status"],
  );
  assert.deepEqual(
    parameters.slice(5).map((param) => param.required),
    [false, false, false],
  );
});

void test("changing only the zone never recreates a completed nominal slot or its reminder", async () => {
  const o = await owner("done-zone");
  const { id, ...fields } = schedule({
    endsOn: null,
    recurrence: { kind: "once", times: ["09:00"] },
    remind: true,
  });
  assert.equal(
    (await call("POST", o.path + "/schedules", o.token, { id, ...fields }))
      .status,
    201,
  );
  const original = (await calendar(o, "2027-03-27", "2027-03-27")).items[0]!;
  assert.equal(original.scheduledAt, "2027-03-27T08:00:00.000Z");
  now = new Date("2027-03-27T08:15:00Z");
  const done = await call(
    "PUT",
    o.path + "/occurrences/" + original.id + "/outcome",
    o.token,
    { status: "done" },
  );
  assert.equal(done.status, 200);
  const edit = await call("PUT", o.path + "/schedules/" + id, o.token, {
    ...fields,
    expectedVersion: 1,
    timeZone: "UTC",
  });
  assert.equal(edit.status, 200);
  assert.equal(edit.body.version, 2);
  assert.deepEqual(
    (await calendar(o, "2027-03-27", "2027-03-27", "UTC")).items,
    [done.body],
  );

  const { Database } = await import("../src/database/database.js");
  const { CareReminderRunner } = await import("../src/care/reminders.js");
  const db = new Database(runtimeUrl);
  const delivered: string[] = [];
  const runner = new CareReminderRunner(
    db,
    {
      async send(message) {
        delivered.push(message.occurrenceId);
        return "accepted";
      },
    },
    async () => now,
  );
  try {
    now = new Date("2027-03-27T09:00:00Z");
    assert.equal(await runner.tick(), 0);
    assert.deepEqual(delivered, []);

    const distinct = await call("PUT", o.path + "/schedules/" + id, o.token, {
      ...fields,
      expectedVersion: 2,
      timeZone: "UTC",
      recurrence: { kind: "once", times: ["09:30"] },
    });
    assert.equal(distinct.status, 200);
    assert.equal(distinct.body.version, 3);
    const items = (await calendar(o, "2027-03-27", "2027-03-27", "UTC")).items;
    const next = items[1]!;
    assert.deepEqual(items[0], done.body);
    assert.equal(items.length, 2);
    assert.equal(next.scheduledAt, "2027-03-27T09:30:00.000Z");
    assert.equal(next.status, "pending");
    assert.notEqual(next.id, original.id);
    now = new Date("2027-03-27T09:30:00Z");
    assert.equal(await runner.tick(), 1);
    assert.deepEqual(delivered, [next.id]);
  } finally {
    await db.close();
  }
});

void test("zone edit preserves skipped and overdue slots while moving still-future pending slots", async () => {
  const o = await owner("elapsed-zone");
  const { id, ...fields } = schedule({
    endsOn: "2027-03-27",
    recurrence: { kind: "daily", times: ["09:00", "09:30", "10:00"] },
  });
  assert.equal(
    (await call("POST", o.path + "/schedules", o.token, { id, ...fields }))
      .status,
    201,
  );
  const [skipped, overdue, future] = (
    await calendar(o, "2027-03-27", "2027-03-27")
  ).items;
  assert.ok(skipped && overdue && future);
  now = new Date("2027-03-27T08:45:00Z");
  assert.equal(
    (
      await call(
        "PUT",
        o.path + "/occurrences/" + skipped.id + "/outcome",
        o.token,
        { status: "skipped" },
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await call("PUT", o.path + "/schedules/" + id, o.token, {
        ...fields,
        expectedVersion: 1,
        timeZone: "UTC",
      })
    ).status,
    200,
  );
  const items = (await calendar(o, "2027-03-27", "2027-03-27", "UTC")).items;
  assert.deepEqual(
    items.map(({ localTime, status, scheduledAt }) => [
      localTime,
      status,
      scheduledAt,
    ]),
    [
      ["09:00", "skipped", "2027-03-27T08:00:00.000Z"],
      ["09:30", "pending", "2027-03-27T08:30:00.000Z"],
      ["10:00", "pending", "2027-03-27T10:00:00.000Z"],
    ],
  );
  assert.equal(items[0]?.id, skipped.id);
  assert.equal(items[1]?.id, overdue.id);
  assert.equal(items[1]?.overdue, true);
  assert.equal(items[1]?.markedAt, null);
  assert.notEqual(items[2]?.id, future.id);
});

void test("a rejected schedule edit rolls back the previous occurrence and reminder changes", async () => {
  const o = await owner("edit-rollback");
  const { id, ...original } = schedule({ remind: true });
  const path = o.path + "/schedules";
  const created = await call("POST", path, o.token, { id, ...original });
  assert.equal(created.status, 201);

  async function snapshot() {
    const scheduleRows = await pool.query(
      "SELECT version, title, covered_until FROM care_schedules WHERE owner_id=$1 AND pet_id=$2 AND id=$3",
      [o.parentId, o.petId, id],
    );
    const occurrenceRows = await pool.query(
      "SELECT id, schedule_version, status, reminder_state, reminder_at FROM care_occurrences WHERE owner_id=$1 AND pet_id=$2 AND schedule_id=$3 ORDER BY id",
      [o.parentId, o.petId, id],
    );
    return {
      scheduleRows: scheduleRows.rows,
      occurrenceRows: occurrenceRows.rows,
    };
  }

  const before = await snapshot();
  assert.equal(before.scheduleRows.length, 1);
  assert.ok(before.occurrenceRows.length > 0);
  assert.ok(
    before.occurrenceRows.every(
      (row) =>
        row.status === "pending" &&
        row.reminder_state === "pending" &&
        row.reminder_at !== null,
    ),
  );

  // Reject replacing the schedule row after the edit has stopped the old reminders.
  await pool.query(
    "ALTER TABLE care_schedules ADD CONSTRAINT care_test_reject_edit CHECK (title <> 'Synthetic rejected edit')",
  );
  const edited = {
    ...original,
    title: "Synthetic rejected edit",
    expectedVersion: 1,
  };
  try {
    const failed = await call("PUT", path + "/" + id, o.token, edited);
    assert.equal(failed.status, 500);
    assert.deepEqual(await snapshot(), before);
  } finally {
    await pool.query(
      "ALTER TABLE care_schedules DROP CONSTRAINT care_test_reject_edit",
    );
  }

  const retried = await call("PUT", path + "/" + id, o.token, edited);
  assert.equal(retried.status, 200);
  assert.equal(retried.body.version, 2);
});
