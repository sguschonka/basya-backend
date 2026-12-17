import {
  weight,
  weightSummary,
  weightHistory,
} from "../src/measurements/contracts.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { Pool } from "pg";
import { z } from "zod";
import { createApp } from "../src/app.js";
import { careResponses } from "../src/care/contracts.js";
import { CareReminderRunner } from "../src/care/reminders.js";
import { extendCareSchedules } from "../src/care/materialize.js";
import { Database } from "../src/database/database.js";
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
const workerDb = new Database(runtimeUrl);
const apps: Awaited<ReturnType<typeof createApp>>[] = [];
const base: string[] = [];
let now = new Date("2027-03-27T00:00:00Z");

before(async () => {
  await applyMigrations(pool);
  for (let i = 0; i < 2; i++) {
    const app = await createApp({
      databaseUrl: runtimeUrl,
      secret: testKey,
      google: { verify: async () => null },
      careClock: async () => now,
    });
    apps.push(app);
    await app.listen(0, "127.0.0.1");
    base.push(await app.getUrl());
  }
});
beforeEach(async () => {
  await pool.query(
    "TRUNCATE accounts,auth_sessions,auth_rate_limits,pets CASCADE",
  );
  now = new Date("2027-03-27T00:00:00Z");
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
  body?: unknown,
  app = 0,
) {
  const response = await fetch(base[app] + "/api/v1" + path, {
    method,
    headers: {
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(12000),
  });
  return {
    status: response.status,
    body:
      response.status === 204
        ? null
        : await (response.json() as Promise<unknown>),
  };
}
async function owner(label: string) {
  const response = await call("POST", "/auth/register", undefined, {
    email: fixtureEmail(label),
    password,
  });
  assert.equal(response.status, 201);
  const session = z
    .object({ token: z.string(), account: z.object({ id: z.uuid() }) })
    .parse(response.body);
  const id = randomUUID();
  assert.equal(
    (
      await call("POST", "/pets", session.token, {
        id,
        name: "Synthetic",
        species: "cat",
      })
    ).status,
    201,
  );
  return {
    id,
    accountId: session.account.id,
    token: session.token,
    path: "/pets/" + id + "/care",
  };
}
type Owner = Awaited<ReturnType<typeof owner>>;

async function schedule(o: Owner, override: Record<string, unknown> = {}) {
  const input = {
    id: randomUUID(),
    title: "Synthetic care",
    kind: "care",
    timeZone: "Europe/Berlin",
    startsOn: "2027-03-27",
    endsOn: "2027-03-30",
    recurrence: { kind: "daily", times: ["02:30", "08:00"] },
    remind: true,
    ...override,
  };
  const response = await call("POST", o.path + "/schedules", o.token, input);
  assert.equal(response.status, 201);
  return { id: input.id, input };
}
async function items(
  o: Owner,
  day = "2027-03-27",
  to = day,
  zone = "Europe/Berlin",
) {
  const response = await call(
    "GET",
    o.path +
      `/occurrences?from=${day}&to=${to}&timeZone=${encodeURIComponent(zone)}&details=actions`,
    o.token,
  );
  assert.equal(response.status, 200);
  return careResponses.calendarWithActions.parse(response.body).items;
}
const actionPath = (o: Owner, id: string) =>
  o.path + "/occurrences/" + id + "/actions";
const legacyPath = (o: Owner, id: string) =>
  o.path + "/occurrences/" + id + "/outcome";

void test("a DST gap is rejected, and a single moved occurrence keeps nominal identity and exact replay through series edit", async () => {
  const a = await owner("actions-move");
  const other = await owner("actions-foreign");
  const s = await schedule(a);
  const picked = (await items(a)).find((x) => x.localTime === "02:30")!;
  const endpoint = actionPath(a, picked.id);
  assert.equal(picked.action.revision, 0);
  const cmd = {
    kind: "reschedule",
    commandId: randomUUID(),
    expectedRevision: 0,
    localDate: "2027-03-28",
    localTime: "02:30",
  };
  assert.deepEqual(await call("POST", endpoint, a.token, cmd), {
    status: 409,
    body: { code: "CARE_ACTION_UNAVAILABLE" },
  });
  const good = { ...cmd, localDate: "2027-03-29", localTime: "09:00" };
  assert.equal((await call("POST", endpoint, other.token, good)).status, 404);
  assert.equal((await call("GET", endpoint, other.token)).status, 404);
  const saved = await call("POST", endpoint, a.token, good);
  assert.deepEqual(saved, {
    status: 200,
    body: { commandId: cmd.commandId, revision: 1 },
  });
  assert.deepEqual(await call("POST", endpoint, a.token, good, 1), saved);
  assert.deepEqual(
    await call("POST", endpoint, a.token, { ...good, localTime: "09:10" }),
    { status: 409, body: { code: "CARE_ACTION_CONFLICT" } },
  );
  const body: Record<string, unknown> = { ...s.input };
  delete body.id;
  const updated = await call("PUT", a.path + "/schedules/" + s.id, a.token, {
    ...body,
    expectedVersion: 1,
    recurrence: { kind: "daily", times: ["02:30", "08:00", "09:00"] },
  });
  assert.equal(updated.status, 200);
  const all = await items(a, "2027-03-27", "2027-03-30");
  const moved = all.find((x) => x.id === picked.id)!;
  assert.equal(moved.localDate, "2027-03-29");
  assert.equal(moved.localTime, "09:00");
  assert.equal(moved.scheduledAt, "2027-03-29T07:00:00.000Z");
  assert.equal(
    all.filter((x) => x.scheduledAt === moved.scheduledAt).length,
    1,
  );
  assert.equal(
    all.some((x) => x.localDate === "2027-03-27" && x.localTime === "02:30"),
    false,
  );
  assert.deepEqual(await call("POST", endpoint, a.token, good), saved);
  const history = careResponses.actionHistory.parse(
    (await call("GET", endpoint, a.token)).body,
  );
  assert.equal(history.items.length, 1);
  assert.equal(
    history.items[0]?.previousScheduledAt,
    "2027-03-27T01:30:00.000Z",
  );
  assert.equal(history.items[0]?.scheduledAt, moved.scheduledAt);
  assert.equal(history.nextBeforeRevision, null);
});

void test("only one undo wins, a delayed old mark cannot reopen the result, and exact replay keeps newer evidence", async () => {
  const a = await owner("actions-undo");
  await schedule(a);
  const first = (await items(a))[0]!;
  const endpoint = actionPath(a, first.id);
  now = new Date("2027-03-27T03:00:00Z");
  const mark = await call("PUT", legacyPath(a, first.id), a.token, {
    status: "done",
  });
  assert.equal(mark.status, 200);
  assert.equal(careResponses.occurrence.parse(mark.body).status, "done");
  const inputs = [0, 1].map(() => ({
    kind: "undo-outcome",
    commandId: randomUUID(),
    expectedRevision: 1,
  }));
  const replies = await Promise.all(
    inputs.map((input, i) => call("POST", endpoint, a.token, input, i)),
  );
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409]);
  const winner = inputs[replies.findIndex((r) => r.status === 200)]!;
  assert.deepEqual(
    await call("PUT", legacyPath(a, first.id), a.token, { status: "done" }),
    { status: 409, body: { code: "CARE_ACTION_CONFLICT" } },
  );
  const redone = {
    kind: "record-outcome",
    commandId: randomUUID(),
    expectedRevision: 2,
    status: "skipped",
  };
  assert.deepEqual(await call("POST", endpoint, a.token, redone), {
    status: 200,
    body: { commandId: redone.commandId, revision: 3 },
  });
  assert.deepEqual(await call("POST", endpoint, a.token, winner), {
    status: 200,
    body: { commandId: winner.commandId, revision: 2 },
  });
  const view = (await items(a)).find((x) => x.id === first.id)!;
  assert.equal(view.status, "skipped");
  assert.equal(view.action.revision, 3);
  const history = careResponses.actionHistory.parse(
    (await call("GET", endpoint, a.token)).body,
  );
  assert.deepEqual(
    history.items.map((x) => [x.kind, x.previousStatus, x.status]),
    [
      ["record-outcome", "pending", "skipped"],
      ["undo-outcome", "done", "pending"],
      ["record-outcome", "pending", "done"],
    ],
  );
  assert.equal(history.items[1]?.previousMarkedAt, "2027-03-27T03:00:00.000Z");
  const prior = careResponses.actionHistory.parse(
    (await call("GET", endpoint + "?beforeRevision=2", a.token)).body,
  );
  assert.deepEqual(
    prior.items.map((x) => x.revision),
    [1],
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
        "SELECT 1 FROM care_occurrence_actions WHERE owner_id=$1",
        [a.accountId],
      )
    ).rowCount,
    0,
  );
});

void test("medication and vaccinations reject every new action; original explicit mark is still allowed", async () => {
  const a = await owner("actions-medical");
  for (const kind of ["medication", "vaccination"]) await schedule(a, { kind });
  const first = (await items(a)).filter((row) => row.localTime === "02:30");
  assert.equal(first.length, 2);
  now = new Date("2027-03-27T03:00:00Z");
  for (const item of first) {
    const endpoint = actionPath(a, item.id);
    for (const [kind, fields] of [
      ["reschedule", { localDate: "2027-03-28", localTime: "09:00" }],
      ["snooze", { minutes: 5 }],
      ["undo-outcome", {}],
      ["record-outcome", { status: "done" }],
    ] as const) {
      assert.deepEqual(
        await call("POST", endpoint, a.token, {
          kind,
          commandId: randomUUID(),
          expectedRevision: 0,
          ...fields,
        }),
        { status: 409, body: { code: "CARE_ACTION_UNAVAILABLE" } },
      );
    }
    assert.equal(
      (await call("PUT", legacyPath(a, item.id), a.token, { status: "done" }))
        .status,
      200,
    );
    assert.equal(
      (await call("PUT", legacyPath(a, item.id), a.token, { status: "done" }))
        .status,
      200,
    );
    assert.deepEqual(
      await call("POST", endpoint, a.token, {
        kind: "undo-outcome",
        commandId: randomUUID(),
        expectedRevision: 1,
      }),
      { status: 409, body: { code: "CARE_ACTION_UNAVAILABLE" } },
    );
    assert.equal(
      careResponses.actionHistory.parse(
        (await call("GET", endpoint, a.token)).body,
      ).items.length,
      1,
    );
  }
});

void test("snooze only moves an unsent reminder; a fake provider's unknown result never repeats", async () => {
  const a = await owner("actions-snooze");
  await schedule(a, {
    timeZone: "UTC",
    recurrence: { kind: "once", times: ["08:00"] },
    endsOn: "2027-03-27",
  });
  const item = (await items(a, "2027-03-27", "2027-03-27", "UTC"))[0]!;
  const endpoint = actionPath(a, item.id);
  now = new Date("2027-03-27T07:59:00Z");
  const command = {
    kind: "snooze",
    minutes: 5,
    expectedRevision: 0,
    commandId: randomUUID(),
  };
  const saved = await call("POST", endpoint, a.token, command);
  assert.equal(saved.status, 200);
  assert.deepEqual(await call("POST", endpoint, a.token, command), saved);
  const view = (await items(a, "2027-03-27", "2027-03-27", "UTC"))[0]!;
  assert.equal(view.scheduledAt, "2027-03-27T08:00:00.000Z");
  let sent = 0;
  const runner = new CareReminderRunner(
    workerDb,
    {
      send: async () => {
        sent++;
        return "unknown";
      },
    },
    async () => now,
  );
  now = new Date("2027-03-27T08:00:01Z");
  assert.equal(await runner.tick(), 0);
  now = new Date("2027-03-27T08:05:00Z");
  assert.equal(await runner.tick(), 1);
  assert.equal(sent, 1);
  assert.deepEqual(
    await call("POST", endpoint, a.token, {
      ...command,
      commandId: randomUUID(),
      expectedRevision: 1,
    }),
    { status: 409, body: { code: "CARE_ACTION_UNAVAILABLE" } },
  );
  now = new Date("2027-03-27T08:10:00Z");
  assert.equal(await runner.tick(), 0);
  assert.equal(sent, 1);
});

void test("journal insert failure rolls back the occurrence and allows a later exact command", async () => {
  const a = await owner("actions-rollback");
  await schedule(a);
  const row = (await items(a))[0]!;
  const endpoint = actionPath(a, row.id);
  const command = {
    kind: "reschedule",
    commandId: randomUUID(),
    expectedRevision: 0,
    localDate: "2027-03-29",
    localTime: "09:00",
  };
  await pool.query(`CREATE FUNCTION test_reject_care_journal() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'synthetic audit rollback probe'; END; $$;
    CREATE TRIGGER test_reject_care_journal BEFORE INSERT ON care_occurrence_actions
      FOR EACH ROW EXECUTE FUNCTION test_reject_care_journal()`);
  try {
    assert.deepEqual(await call("POST", endpoint, a.token, command), {
      status: 500,
      body: { code: "INTERNAL_ERROR" },
    });
    const again = (await items(a)).find((x) => x.id === row.id)!;
    assert.equal(again.scheduledAt, row.scheduledAt);
    assert.equal(again.action.revision, 0);
    assert.equal(
      (
        await pool.query(
          "SELECT 1 FROM care_occurrence_actions WHERE occurrence_id=$1",
          [row.id],
        )
      ).rowCount,
      0,
    );
  } finally {
    await pool.query(
      "DROP TRIGGER test_reject_care_journal ON care_occurrence_actions; DROP FUNCTION test_reject_care_journal()",
    );
  }
  assert.equal((await call("POST", endpoint, a.token, command)).status, 200);
});

void test("Today uses selected civil date, disjoint groups and exact progress beyond eight preview rows", async () => {
  now = new Date("2027-03-19T00:00:00Z");
  const a = await owner("care-today");
  const foreign = await owner("care-today-foreign");
  await schedule(a, {
    startsOn: "2027-03-20",
    endsOn: "2027-04-06",
    recurrence: {
      kind: "daily",
      times: [
        "06:00",
        "07:00",
        "08:00",
        "09:00",
        "10:00",
        "11:00",
        "12:00",
        "13:00",
      ],
    },
    remind: false,
  });
  await schedule(a, {
    startsOn: "2027-03-28",
    endsOn: "2027-03-28",
    recurrence: {
      kind: "daily",
      times: [
        "14:00",
        "15:00",
        "16:00",
        "17:00",
        "18:00",
        "19:00",
        "20:00",
        "21:00",
      ],
    },
    remind: false,
  });
  const dayRows = await items(a, "2027-03-28");
  const oldRows = await items(a, "2027-03-20");
  assert.equal(dayRows.length, 16);
  now = new Date("2027-03-28T04:20:00Z"); // 06:20 local, immediately after first task.
  const first = dayRows[0]!;
  assert.equal(
    (await call("PUT", legacyPath(a, first.id), a.token, { status: "done" }))
      .status,
    200,
  );

  const endpoint = a.path + "/today?timeZone=Europe%2FBerlin";
  const response = await call("GET", endpoint, a.token);
  assert.equal(response.status, 200);
  const parsed = careResponses.today.parse(response.body);
  assert.equal(parsed.localDate, "2027-03-28");
  assert.equal(parsed.from, "2027-03-21");
  assert.equal(parsed.to, "2027-04-04");
  assert.deepEqual(parsed.progress, {
    total: 16,
    done: 1,
    skipped: 0,
    pending: 15,
  });
  assert.equal(parsed.today.items.length, 8);
  assert.equal(parsed.today.hasMore, true);
  assert.equal(
    parsed.today.items.some(
      (row) => row.id === first.id && row.status === "done",
    ),
    true,
  );
  assert.equal(parsed.overdue.items.length, 8);
  assert.equal(parsed.overdue.hasMore, true);
  assert.equal(
    parsed.overdue.items.every(
      (row) => row.overdue && row.localDate >= "2027-03-21",
    ),
    true,
  );
  assert.equal(
    parsed.overdue.items.some((row) =>
      oldRows.some((old) => old.id === row.id),
    ),
    false,
  );
  assert.equal(parsed.upcoming.items.length, 8);
  assert.equal(parsed.upcoming.hasMore, true);
  assert.equal(
    parsed.upcoming.items.every(
      (row) => row.localDate > "2027-03-28" && !row.overdue,
    ),
    true,
  );
  const ids = [
    ...parsed.today.items,
    ...parsed.overdue.items,
    ...parsed.upcoming.items,
  ].map((row) => row.id);
  assert.equal(new Set(ids).size, ids.length);
  const utcResponse = await call(
    "GET",
    a.path + "/today?timeZone=UTC",
    a.token,
  );
  assert.equal(
    careResponses.today.parse(utcResponse.body).localDate,
    "2027-03-28",
  );
  const west = await call(
    "GET",
    a.path + "/today?timeZone=America%2FLos_Angeles",
    a.token,
  );
  assert.equal(careResponses.today.parse(west.body).localDate, "2027-03-27");
  assert.deepEqual(await call("GET", endpoint, foreign.token), {
    status: 404,
    body: { code: "CARE_NOT_FOUND" },
  });
  assert.equal(
    (await call("GET", a.path + "/today?timeZone=Europe%2FAthenss", a.token))
      .status,
    400,
  );
  const empty = careResponses.today.parse(
    (await call("GET", foreign.path + "/today?timeZone=UTC", foreign.token))
      .body,
  );
  assert.deepEqual(empty.progress, {
    total: 0,
    done: 0,
    skipped: 0,
    pending: 0,
  });
  assert.deepEqual(empty.overdue, { items: [], hasMore: false });
});

void test("calendar filters apply before paging and stale filter cursors are rejected without queries outside the pet", async () => {
  const a = await owner("care-filtered-cursor");
  const s = await schedule(a, {
    timeZone: "UTC",
    startsOn: "2027-03-28",
    endsOn: "2027-03-29",
    recurrence: { kind: "daily", times: ["08:00"] },
    remind: false,
  });
  await pool.query(
    `INSERT INTO care_occurrences
      (owner_id,pet_id,schedule_id,schedule_version,title,kind,time_zone,local_on,local_time,scheduled_at)
      SELECT $1,$2,$3,1,'Synthetic paging','care','UTC','2027-03-28'::date,
        ('00:00'::time + m*interval '1 minute'),
        '2027-03-28T00:00:00Z'::timestamptz + m*interval '1 minute'
      FROM generate_series(1,201) AS g(m)`,
    [a.accountId, a.id, s.id],
  );
  const basePath =
    a.path + "/occurrences?from=2027-03-28&to=2027-03-28&timeZone=UTC";
  const path = basePath + "&kind=care&status=pending";
  const first = careResponses.calendar.parse(
    (await call("GET", path, a.token)).body,
  );
  assert.equal(first.items.length, 200);
  assert(first.nextCursor);
  const next = careResponses.calendar.parse(
    (await call("GET", path + "&after=" + first.nextCursor, a.token)).body,
  );
  assert.equal(next.items.length, 2);
  assert.equal(next.nextCursor, null);
  assert.deepEqual(
    await call(
      "GET",
      basePath + "&kind=feeding&after=" + first.nextCursor,
      a.token,
    ),
    { status: 400, body: { code: "INVALID_INPUT" } },
  );
  assert.deepEqual(
    await call("GET", basePath + "&after=" + first.nextCursor, a.token),
    { status: 400, body: { code: "INVALID_INPUT" } },
  );
});

void test("a single move serializes against its schedule and remains unique in same-version rolling extension", async () => {
  const a = await owner("actions-roll");
  const s = await schedule(a, {
    timeZone: "UTC",
    endsOn: null,
    recurrence: { kind: "daily", times: ["08:00"] },
  });
  now = new Date("2027-04-04T06:00:00Z");
  const item = (await items(a, "2027-04-05", "2027-04-05", "UTC"))[0]!;
  const endpoint = actionPath(a, item.id);
  const command = {
    kind: "reschedule",
    commandId: randomUUID(),
    expectedRevision: 0,
    localDate: "2027-05-28",
    localTime: "08:00",
  };
  let inProgress: ReturnType<typeof call> | undefined;
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    const pid = (
      await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows[0]!.pid;
    await holder.query(
      "SELECT id FROM care_schedules WHERE owner_id=$1 AND pet_id=$2 AND id=$3 FOR UPDATE",
      [a.accountId, a.id, s.id],
    );
    inProgress = call("POST", endpoint, a.token, command, 1);
    let waiting = false;
    const deadline = Date.now() + 2000;
    while (!waiting && Date.now() < deadline) {
      const state = await pool.query<{ waiting: boolean }>(
        "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting",
        [pid],
      );
      waiting = state.rows[0]!.waiting;
      if (!waiting) await pause(8);
    }
    assert(
      waiting,
      "a pending move must wait on its schedule before updating an occurrence",
    );
    await holder.query("COMMIT");
    assert.equal((await inProgress).status, 200);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
    await inProgress?.catch(() => {});
  }
  assert.equal(await extendCareSchedules(workerDb, async () => now), 1);
  const future = await items(a, "2027-05-28", "2027-05-28", "UTC");
  assert.equal(future.length, 1);
  assert.equal(future[0]?.id, item.id);
  assert.equal(future[0]?.scheduleVersion, 1);
});

function nextEdit(input: Record<string, unknown>) {
  const body = { ...input };
  delete body.id;
  return body;
}

void test("a moved once stays active after its original day, consumes quota, and is cancellable without duplication", async () => {
  const a = await owner("actions-moved-once-active");
  const s = await schedule(a, {
    timeZone: "UTC",
    endsOn: "2027-03-27",
    recurrence: { kind: "once", times: ["08:00"] },
  });
  const item = (await items(a, "2027-03-27", "2027-03-27", "UTC"))[0]!;
  const cmd = {
    kind: "reschedule",
    commandId: randomUUID(),
    expectedRevision: 0,
    localDate: "2027-03-29",
    localTime: "09:00",
  };
  const action = actionPath(a, item.id);
  const saved = await call("POST", action, a.token, cmd);
  assert.equal(saved.status, 200);
  now = new Date("2027-03-28T06:00:00Z");
  const lists = careResponses.schedules.parse(
    (await call("GET", a.path + "/schedules", a.token)).body,
  );
  assert(lists.some((row) => row.id === s.id));
  const edit = {
    ...nextEdit(s.input),
    expectedVersion: 1,
    recurrence: { kind: "once", times: ["10:00"] },
  };
  assert.deepEqual(
    await call("PUT", a.path + "/schedules/" + s.id, a.token, edit),
    { status: 409, body: { code: "CARE_ACTION_UNAVAILABLE" } },
  );
  await pool.query(
    `INSERT INTO care_schedules (owner_id,pet_id,id,title,kind,time_zone,starts_on,ends_on,frequency,local_times,weekdays,remind)
      SELECT $1,$2,gen_random_uuid(),'Synthetic quota','care','UTC','2027-03-28','2027-03-29','daily',ARRAY['07:00'::time],'{}',false
      FROM generate_series(1,31)`,
    [a.accountId, a.id],
  );
  const otherInput = {
    ...s.input,
    id: randomUUID(),
    startsOn: "2027-03-29",
    endsOn: "2027-03-29",
  };
  assert.deepEqual(
    await call("POST", a.path + "/schedules", a.token, otherInput),
    { status: 409, body: { code: "CARE_ACTIVE_LIMIT" } },
  );
  const current = await items(a, "2027-03-27", "2027-03-29", "UTC");
  assert.deepEqual(
    current.map((row) => [row.id, row.localTime]),
    [[item.id, "09:00"]],
  );
  assert.equal(
    (
      await call("POST", a.path + "/schedules/" + s.id + "/cancel", a.token, {
        expectedVersion: 1,
      })
    ).status,
    200,
  );
  assert.deepEqual(await call("POST", action, a.token, cmd), saved);
  assert.equal((await items(a, "2027-03-29", "2027-03-29", "UTC")).length, 0);
  assert.equal(
    (
      await pool.query<{ reminder_state: string }>(
        "SELECT reminder_state FROM care_occurrences WHERE id=$1",
        [item.id],
      )
    ).rows[0]?.reminder_state,
    "stopped",
  );
  assert.equal(
    (await call("POST", a.path + "/schedules", a.token, otherInput)).status,
    201,
  );
});

void test("disabling a moved reminder stops unsent delivery but does not cancel the move or rearm on replay", async () => {
  const a = await owner("actions-disable-unsent");
  const s = await schedule(a, {
    timeZone: "UTC",
    endsOn: "2027-03-27",
    recurrence: { kind: "once", times: ["08:00"] },
  });
  const item = (await items(a, "2027-03-27", "2027-03-27", "UTC"))[0]!;
  const path = actionPath(a, item.id);
  const command = {
    kind: "reschedule",
    commandId: randomUUID(),
    expectedRevision: 0,
    localDate: "2027-03-29",
    localTime: "09:00",
  };
  const moved = await call("POST", path, a.token, command);
  assert.equal(moved.status, 200);
  now = new Date("2027-03-28T06:00:00Z");
  const edit = { ...nextEdit(s.input), expectedVersion: 1, remind: false };
  assert.equal(
    (await call("PUT", a.path + "/schedules/" + s.id, a.token, edit)).status,
    200,
  );
  assert.equal(
    (await call("PUT", a.path + "/schedules/" + s.id, a.token, edit)).status,
    409,
  );
  assert.deepEqual(await call("POST", path, a.token, command), moved);
  const current = (await items(a, "2027-03-29", "2027-03-29", "UTC"))[0]!;
  assert.equal(current.id, item.id);
  assert.equal(current.scheduledAt, "2027-03-29T09:00:00.000Z");
  assert.equal(current.status, "pending");
  assert.equal(current.action.canSnooze, false);
  let delivered = 0;
  const worker = new CareReminderRunner(
    workerDb,
    {
      send: async () => {
        delivered++;
        return "accepted";
      },
    },
    async () => now,
  );
  now = new Date("2027-03-29T09:01:00Z");
  assert.equal(await worker.tick(), 0);
  assert.equal(delivered, 0);
});

void test("disabling in-flight moved reminders preserves acceptance and unknown, and prevents retry after known rejection", async () => {
  const a = await owner("actions-disable-in-flight");
  let currentHour = 9;
  for (const result of ["retryable-rejected", "accepted", "unknown"] as const) {
    now = new Date("2027-03-27T00:00:00Z");
    const hour = String(currentHour++).padStart(2, "0");
    const s = await schedule(a, {
      timeZone: "UTC",
      endsOn: "2027-03-27",
      recurrence: { kind: "once", times: ["08:00"] },
    });
    const item = (await items(a, "2027-03-27", "2027-03-27", "UTC")).find(
      (x) => x.scheduleId === s.id,
    )!;
    const path = actionPath(a, item.id);
    const command = {
      kind: "reschedule",
      commandId: randomUUID(),
      expectedRevision: 0,
      localDate: "2027-03-29",
      localTime: hour + ":00",
    };
    assert.equal((await call("POST", path, a.token, command)).status, 200);
    let signalStart!: () => void;
    let finish!: (r: typeof result) => void;
    const started = new Promise<void>((resolve) => {
      signalStart = resolve;
    });
    const send = new Promise<typeof result>((resolve) => {
      finish = resolve;
    });
    let tries = 0;
    const worker = new CareReminderRunner(
      workerDb,
      {
        send: async () => {
          tries++;
          signalStart();
          return send;
        },
      },
      async () => now,
    );
    now = new Date("2027-03-29T" + hour + ":00:00Z");
    const tick = worker.tick();
    try {
      await Promise.race([
        started,
        tick.then(() => {
          throw Error("fake attempt did not start");
        }),
      ]);
      const edit = { ...nextEdit(s.input), expectedVersion: 1, remind: false };
      assert.equal(
        (await call("PUT", a.path + "/schedules/" + s.id, a.token, edit))
          .status,
        200,
      );
      const inFlight = (
        await pool.query(
          "SELECT reminder_state,reminder_attempt FROM care_occurrences WHERE id=$1",
          [item.id],
        )
      ).rows[0];
      assert.deepEqual(inFlight, {
        reminder_state: "sending",
        reminder_attempt: 1,
      });
    } finally {
      finish(result);
      await tick;
    }
    const terminal = () =>
      pool.query(
        "SELECT reminder_state,reminder_attempt,reminder_retry_blocked,status FROM care_occurrences WHERE id=$1",
        [item.id],
      );
    const expected = {
      reminder_state: result === "accepted" ? "sent" : "stopped",
      reminder_attempt: 1,
      reminder_retry_blocked: true,
      status: "pending",
    };
    assert.deepEqual((await terminal()).rows[0], expected);
    assert.equal((await call("POST", path, a.token, command)).status, 200);
    const repeat = { ...nextEdit(s.input), expectedVersion: 2, remind: false };
    assert.equal(
      (await call("PUT", a.path + "/schedules/" + s.id, a.token, repeat))
        .status,
      200,
    );
    assert.deepEqual((await terminal()).rows[0], expected);
    now = new Date("2027-03-29T" + hour + ":05:00Z");
    assert.equal(await worker.tick(), 0);
    assert.equal(tries, 1);
  }
});

for (const mode of ["cancel", "turn-reminders-off"] as const) {
  void test(
    "a due original in-flight reminder cannot retry after schedule " + mode,
    async () => {
      const a = await owner("actions-normal-" + mode);
      const s = await schedule(a, {
        timeZone: "UTC",
        endsOn: "2027-03-27",
        recurrence: { kind: "once", times: ["08:00"] },
      });
      const item = (await items(a, "2027-03-27", "2027-03-27", "UTC"))[0]!;
      let started!: () => void;
      let reply!: () => void;
      const reached = new Promise<void>((resolve) => {
        started = resolve;
      });
      const provider = new Promise<"retryable-rejected">((resolve) => {
        reply = () => resolve("retryable-rejected");
      });
      let sends = 0;
      const worker = new CareReminderRunner(
        workerDb,
        {
          send: async () => {
            sends++;
            started();
            return provider;
          },
        },
        async () => now,
      );
      now = new Date("2027-03-27T08:00:00Z");
      const task = worker.tick();
      try {
        await Promise.race([
          reached,
          task.then(() => {
            throw Error("fake attempt did not start");
          }),
        ]);
        const schedulePath = a.path + "/schedules/" + s.id;
        const result =
          mode === "cancel"
            ? await call(
                "POST",
                schedulePath + "/cancel",
                a.token,
                { expectedVersion: 1 },
                1,
              )
            : await call(
                "PUT",
                schedulePath,
                a.token,
                { ...nextEdit(s.input), expectedVersion: 1, remind: false },
                1,
              );
        assert.equal(result.status, 200);
        const state = (
          await pool.query(
            "SELECT reminder_state,reminder_attempt,reminder_retry_blocked,manually_rescheduled FROM care_occurrences WHERE id=$1",
            [item.id],
          )
        ).rows[0];
        assert.deepEqual(state, {
          reminder_state: "sending",
          reminder_attempt: 1,
          reminder_retry_blocked: true,
          manually_rescheduled: false,
        });
        if (mode === "cancel") {
          const retry = await call("POST", schedulePath + "/cancel", a.token, {
            expectedVersion: 1,
          });
          assert.deepEqual(retry, result);
        }
      } finally {
        reply();
        await task;
      }
      const terminal = (
        await pool.query(
          "SELECT reminder_state,reminder_attempt,reminder_at FROM care_occurrences WHERE id=$1",
          [item.id],
        )
      ).rows[0];
      assert.deepEqual(terminal, {
        reminder_state: "stopped",
        reminder_attempt: 1,
        reminder_at: null,
      });
      now = new Date("2027-03-27T08:06:00Z");
      assert.equal(await worker.tick(), 0);
      assert.equal(sends, 1);
    },
  );
}

void test("recurring to once cannot leave an extra moved pending instance, but terminal moves keep history", async () => {
  const a = await owner("actions-recurring-to-once");
  const s = await schedule(a, {
    timeZone: "UTC",
    recurrence: { kind: "daily", times: ["08:00"] },
    remind: false,
  });
  const item = (await items(a, "2027-03-27", "2027-03-27", "UTC"))[0]!;
  const moved = await call("POST", actionPath(a, item.id), a.token, {
    kind: "reschedule",
    commandId: randomUUID(),
    expectedRevision: 0,
    localDate: "2027-03-30",
    localTime: "09:00",
  });
  assert.equal(moved.status, 200);
  const payload = {
    ...nextEdit(s.input),
    expectedVersion: 1,
    startsOn: "2027-04-01",
    endsOn: "2027-04-01",
    recurrence: { kind: "once", times: ["07:00"] },
  };
  const before = await items(a, "2027-03-27", "2027-04-02", "UTC");
  assert.deepEqual(
    await call("PUT", a.path + "/schedules/" + s.id, a.token, payload),
    { status: 409, body: { code: "CARE_ACTION_UNAVAILABLE" } },
  );
  assert.deepEqual(await items(a, "2027-03-27", "2027-04-02", "UTC"), before);
  now = new Date("2027-03-30T10:00:00Z");
  assert.equal(
    (
      await call("POST", actionPath(a, item.id), a.token, {
        kind: "record-outcome",
        commandId: randomUUID(),
        expectedRevision: 1,
        status: "done",
      })
    ).status,
    200,
  );
  assert.equal(
    (await call("PUT", a.path + "/schedules/" + s.id, a.token, payload)).status,
    200,
  );
  const after = await items(a, "2027-03-27", "2027-04-02", "UTC");
  const old = after.find((row) => row.id === item.id)!;
  assert.equal(old.status, "done");
  assert.equal(old.scheduledAt, "2027-03-30T09:00:00.000Z");
  assert.deepEqual(
    after
      .filter(
        (row) =>
          row.status === "pending" &&
          Date.parse(row.scheduledAt) > now.valueOf(),
      )
      .map((row) => row.scheduledAt),
    ["2027-04-01T07:00:00.000Z"],
  );
  const history = careResponses.actionHistory.parse(
    (await call("GET", actionPath(a, item.id), a.token)).body,
  );
  assert.deepEqual(
    history.items.map((x) => x.kind),
    ["record-outcome", "reschedule"],
  );
});

void test("dashboard preview falls back to the full local day without mixing pets", async () => {
  const a = await owner("dashboard-nine");
  const sibling = randomUUID();
  assert.equal(
    (
      await call("POST", "/pets", a.token, {
        id: sibling,
        name: "Sibling",
        species: "cat",
      })
    ).status,
    201,
  );
  const b = { ...a, id: sibling, path: "/pets/" + sibling + "/care" };
  await schedule(b);
  await schedule(a, {
    recurrence: {
      kind: "daily",
      times: Array.from({ length: 8 }, (_, n) => String(n + 10) + ":00"),
    },
  });
  await schedule(a, { recurrence: { kind: "daily", times: ["23:30"] } });
  const read = async () =>
    careResponses.today.parse(
      (await call("GET", a.path + "/today?timeZone=Europe%2FBerlin", a.token))
        .body,
    );
  const preview = await read();
  const day = await items(a);
  assert.equal(day.length, 9);
  assert.equal(preview.progress.total, day.length);
  assert.equal(preview.today.hasMore, true);
  assert.deepEqual(preview.today.items, day.slice(0, 8));
  assert.equal((await items(b)).length, 2);
  now = new Date("2027-03-27T23:01:00Z");
  const tomorrow = await read();
  assert.equal(tomorrow.localDate, "2027-03-28");
  assert.equal(tomorrow.progress.total, 9);
  assert.equal(tomorrow.overdue.hasMore, true);
});

void test("weight summary follows local dates, independent care marks and owner isolation", async () => {
  now = new Date("2026-12-17T06:41:00Z");
  const a = await owner("weight-a"),
    b = await owner("weight-b");
  const path = "/pets/" + a.id + "/weights";
  const summary = async (period = "month") =>
    weightSummary.parse(
      (
        await call(
          "GET",
          path + "/summary?period=" + period + "&timeZone=Europe%2FMinsk",
          a.token,
        )
      ).body,
    );
  assert.deepEqual(await summary(), {
    from: "2026-11-17",
    to: "2026-12-17",
    period: "month",
    timeZone: "Europe/Minsk",
    points: [],
    latest: null,
    changeGrams: null,
  });
  const task = await schedule(a, {
    startsOn: "2026-12-17",
    endsOn: null,
    measurement: "weight",
    timeZone: "Europe/Minsk",
    recurrence: { kind: "once", times: ["10:00"] },
  });
  const last = {
    id: randomUUID(),
    weightGrams: 1800,
    measuredAt: "2026-12-17T09:00:00+03:00",
    comment: "test",
  };
  const post = (data: unknown) => call("POST", path, a.token, data);
  const saved = await post(last);
  assert.equal(saved.status, 201);
  assert.deepEqual(await post(last), saved);
  assert.equal((await post({ ...last, weightGrams: 1790 })).status, 409);
  assert.equal((await summary()).changeGrams, null);
  for (const bad of [
    { weightGrams: 0 },
    { weightGrams: 1.5 },
    { measuredAt: "2027-01-01T00:00:00Z" },
  ]) {
    assert.equal((await post({ ...last, ...bad })).status, 400);
  }
  for (const [stamp, grams] of [
    ["2026-11-16T20:59:59Z", 1200],
    ["2026-11-16T21:00:00Z", 1320],
  ] as const) {
    assert.equal(
      (await post({ id: randomUUID(), weightGrams: grams, measuredAt: stamp }))
        .status,
      201,
    );
  }
  const view = await summary();
  assert.equal(view.latest?.id, last.id);
  assert.equal(view.changeGrams, 480);
  assert.deepEqual(
    view.points.map((p) => p.weightGrams),
    [1320, 1800],
  );
  assert.equal((await summary("week")).points.length, 1);
  assert.equal((await summary("quarter")).points.length, 3);
  assert.equal((await summary("year")).points.length, 3);
  const occ = (await items(a, "2026-12-17", "2026-12-17", "Europe/Minsk"))[0]!;
  assert.equal(occ.scheduleId, task.id);
  assert.equal(occ.measurement, "weight");
  assert.equal(occ.status, "pending");
  assert.equal((await call("GET", path, b.token)).status, 404);
  assert.equal((await call("POST", path, b.token, last)).status, 404);
  const url = path + "/" + last.id;
  assert.equal(
    (await call("PATCH", url, b.token, { weightGrams: 2 })).status,
    404,
  );
  assert.equal((await call("DELETE", url, b.token)).status, 404);
  const updated = weight.parse(
    (await call("PATCH", url, a.token, { comment: null, weightGrams: 1810 }))
      .body,
  );
  assert.equal(updated.comment, null);
  assert.equal((await summary()).changeGrams, 490);
  assert.equal((await call("DELETE", url, a.token)).status, 204);
  assert.equal((await summary()).latest?.weightGrams, 1320);
});
void test("weight history cursor orders equal timestamps and survives a deleted boundary", async () => {
  const a = await owner("weight-pages");
  const path = "/pets/" + a.id + "/weights";
  await pool.query(
    "INSERT INTO pet_weights(owner_id,pet_id,id,weight_grams,measured_at) SELECT $1,$2,gen_random_uuid(),1000,'2026-01-01' FROM generate_series(1,51)",
    [a.accountId, a.id],
  );
  const page = weightHistory.parse((await call("GET", path, a.token)).body);
  assert.equal(page.items.length, 50);
  assert(page.nextCursor);
  const ids = page.items.map((i) => i.id);
  assert.equal(
    (await call("DELETE", path + "/" + ids.at(-1), a.token)).status,
    204,
  );
  const next = weightHistory.parse(
    (await call("GET", path + "?after=" + page.nextCursor, a.token)).body,
  );
  assert.equal(next.nextCursor, null);
  assert.equal(next.items.length, 1);
  ids.push(next.items[0]!.id);
  assert.deepEqual(ids, [...new Set(ids)].sort().reverse());
  assert.equal((await call("GET", path + "?after=bad", a.token)).status, 400);
});
