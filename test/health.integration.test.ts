import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { healthFixture } from "./health-fixture.js";
import * as schema from "../src/health/contracts.js";
import { careResponses } from "../src/care/contracts.js";
const timeZone = "Europe/Minsk";
void test("vaccinations isolate photos and reschedule exactly once", async (t) => {
  const { call, register, pet, state } = await healthFixture(t);
  const a = await register("vax-a"),
    b = await register("vax-b");
  const path = pet + "/vaccinations";
  const input = {
    id: randomUUID(),
    name: "A",
    timeZone,
    givenOn: "2026-12-01",
    next: { date: "2026-12-21", time: "12:00" },
  };
  const one = path + "/" + input.id;
  const create = async () =>
    schema.vaccine.parse(await (await call("POST", path, a, input)).json());
  const row = await create();
  assert.deepEqual(await create(), row);
  assert.equal(
    (
      await call(
        "POST",
        pet + "/care/schedules/" + row.scheduleId + "/cancel",
        a,
        { expectedVersion: 1 },
      )
    ).status,
    409,
  );
  const photo = one + "/photo";
  const png = await sharp({
    create: { width: 50, height: 50, channels: 3, background: "blue" },
  })
    .png()
    .toBuffer();
  assert.equal((await call("PUT", photo, a, png, "image/png")).status, 200);
  assert.equal((await call("GET", photo, a)).status, 302);
  assert.equal((await call("GET", photo, b)).status, 404);
  assert.equal((await call("DELETE", one, b)).status, 404);
  assert.equal(
    (
      await call("PATCH", one, a, {
        expectedVersion: 1,
        next: { date: "2026-12-23", time: "12:00" },
      })
    ).status,
    200,
  );
  assert.equal(
    (await call("PATCH", one, a, { expectedVersion: 1, next: null })).status,
    409,
  );
  const day = async () =>
    careResponses.calendar.parse(
      await (
        await call(
          "GET",
          pet +
            "/care/occurrences?from=2026-12-20&to=2026-12-24&timeZone=Europe%2FMinsk",
          a,
        )
      ).json(),
    ).items;
  const events = await day();
  assert.deepEqual(
    events.map((x) => x.localDate),
    ["2026-12-23"],
  );
  state.now = new Date("2026-12-23T10:00:00Z");
  assert.equal(
    (
      await call(
        "PUT",
        pet + "/care/occurrences/" + events[0]!.id + "/outcome",
        a,
        { status: "done" },
      )
    ).status,
    200,
  );
  const rows = schema.vaccine
    .array()
    .parse(await (await call("GET", path, a)).json());
  assert.equal(rows[0]?.givenOn, input.givenOn);
  assert.equal((await call("DELETE", one, a)).status, 204);
  assert.equal((await day())[0]?.status, "done");
  assert.equal((await call("GET", photo, a)).status, 404);
});

const courseData = () => ({
  id: randomUUID(),
  name: "Synthetic",
  timeZone,
  startsOn: "2026-12-14",
  endsOn: "2026-12-23",
  medications: [
    { name: "A", dosage: "owner entry", times: ["18:00", "10:00"] },
    { name: "B", dosage: "owner entry", times: ["12:00"] },
  ],
});
void test("treatment progress, replay, overdue and stop preserve the shared journal", async (t) => {
  const { call, register, pet, state } = await healthFixture(t);
  const a = await register("course-a"),
    b = await register("course-b");
  const path = pet + "/treatments",
    input = courseData(),
    one = path + "/" + input.id;
  const post = async () =>
    schema.treatment.parse(await (await call("POST", path, a, input)).json());
  const row = await post();
  assert.deepEqual(await post(), row);
  assert.equal(row.currentDay, 4);
  assert.equal(row.totalDays, 10);
  assert.equal(row.nextIntakeAt, "2026-12-17T07:00:00.000Z");
  assert.equal((await call("GET", one, b)).status, 404);
  assert.equal((await call("POST", one + "/stop", b)).status, 404);
  assert.equal(
    (await call("POST", path, a, { ...input, name: "changed" })).status,
    409,
  );
  state.now = new Date("2026-12-17T07:01:00Z");
  const current = schema.treatment.parse(
    await (await call("GET", one, a)).json(),
  );
  assert.equal(current.overdueCount, 1);
  assert.equal(current.nextIntakeAt, "2026-12-17T09:00:00.000Z");
  const day = async () =>
    careResponses.calendar.parse(
      await (
        await call(
          "GET",
          pet +
            "/care/occurrences?from=2026-12-17&to=2026-12-17&timeZone=Europe%2FMinsk",
          a,
        )
      ).json(),
    ).items;
  const events = await day();
  assert.equal(events.length, 3);
  const outcome = pet + "/care/occurrences/" + events[0]!.id + "/outcome";
  const done = () => call("PUT", outcome, a, { status: "done" });
  const first = await done();
  assert.equal(first.status, 200);
  const stop = async () =>
    schema.treatment.parse(await (await call("POST", one + "/stop", a)).json());
  const stopped = await stop();
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.nextIntakeAt, null);
  assert.deepEqual(await stop(), stopped);
  assert.deepEqual(await (await done()).json(), await first.json());
  assert.equal(
    (await call("PUT", outcome, a, { status: "skipped" })).status,
    409,
  );
  assert.deepEqual(
    (await day()).map((e) => e.status),
    ["done"],
  );
});

void test("health summary: Luna, parallel courses, far vaccination, month endpoints and empty owner", async (t) => {
  const { call, register, pet } = await healthFixture(t);
  const a = await register("health-a"),
    b = await register("health-b");
  const path = pet + "/health/summary?timeZone=Europe%2FMinsk";
  const read = async (token: string) =>
    schema.summary.parse(await (await call("GET", path, token)).json());
  const empty = {
    nextVaccination: null,
    activeTreatments: [],
    weight: { latest: null, points: [] },
  };
  assert.deepEqual(await read(a), empty);
  assert.equal((await call("GET", path)).status, 401);
  const v = {
    id: randomUUID(),
    name: "Synthetic",
    givenOn: "2026-12-01",
    timeZone,
    next: { date: "2027-06-01", time: "12:00" },
  };
  assert.equal((await call("POST", pet + "/vaccinations", a, v)).status, 201);
  assert.equal((await read(a)).nextVaccination?.date, "2027-06-01");
  const vx = pet + "/vaccinations/" + v.id;
  assert.equal(
    (
      await call("PATCH", vx, a, {
        expectedVersion: 1,
        next: { date: "2026-12-21", time: "09:00" },
      })
    ).status,
    200,
  );
  const one = courseData(),
    two = { ...courseData(), endsOn: null };
  for (const input of [
    one,
    two,
    { ...courseData(), startsOn: "2027-01-01", endsOn: null },
  ]) {
    assert.equal(
      (await call("POST", pet + "/treatments", a, input)).status,
      201,
    );
  }
  for (let i = 0; i < 9; i++) {
    assert.equal(
      (
        await call("POST", pet + "/weights", a, {
          id: randomUUID(),
          weightGrams: 1320 + 60 * i,
          measuredAt: new Date(Date.UTC(2026, 11, 9 + i, 6)).toISOString(),
        })
      ).status,
      201,
    );
  }
  const view = await read(a);
  assert.equal(view.nextVaccination?.date, "2026-12-21");
  assert.equal(view.activeTreatments.length, 2);
  const active = view.activeTreatments.find((x) => x.id === one.id);
  assert.equal(active?.currentDay, 4);
  assert.equal(active.totalDays, 10);
  assert.equal(
    view.activeTreatments.find((x) => x.id === two.id)?.totalDays,
    null,
  );
  assert.equal(view.weight.points.length, 7);
  assert.equal(view.weight.points[0]?.weightGrams, 1320);
  assert.equal(view.weight.latest?.weightGrams, 1800);
  assert.deepEqual(view.weight.points.at(-1), view.weight.latest);
  assert.deepEqual(await read(b), empty);
  assert.equal(
    (await call("PATCH", vx, a, { expectedVersion: 2, next: null })).status,
    200,
  );
  assert.equal(
    (await call("POST", pet + "/treatments/" + one.id + "/stop", a)).status,
    200,
  );
  const changed = await read(a);
  assert.equal(changed.nextVaccination, null);
  assert.deepEqual(
    changed.activeTreatments.map((x) => x.id),
    [two.id],
  );
});

void test("course stop racing an intake commits a single consistent outcome", async (t) => {
  const { call, register, pet, state } = await healthFixture(t);
  const token = await register("course-race");
  const input = courseData();
  assert.equal(
    (await call("POST", pet + "/treatments", token, input)).status,
    201,
  );
  state.now = new Date("2026-12-17T07:01:00Z");
  const day = async () =>
    careResponses.calendar.parse(
      await (
        await call(
          "GET",
          pet +
            "/care/occurrences?from=2026-12-17&to=2026-12-17&timeZone=Europe%2FMinsk",
          token,
        )
      ).json(),
    ).items;
  const first = (await day())[0]!;
  const [stop, mark] = await Promise.all([
    call("POST", pet + "/treatments/" + input.id + "/stop", token),
    call("PUT", pet + "/care/occurrences/" + first.id + "/outcome", token, {
      status: "done",
    }),
  ]);
  assert.equal(stop.status, 200);
  assert([200, 404].includes(mark.status));
  assert.deepEqual(
    (await day()).map((x) => [x.id, x.status]),
    mark.status === 200 ? [[first.id, "done"]] : [],
  );
});

void test("health writes roll back all schedules on a late failure", async (t) => {
  const { call, register, pet, admin } = await healthFixture(t);
  const a = await register("health-rollback");
  await admin.pool
    .query(`CREATE FUNCTION fail_second_medication() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN RAISE EXCEPTION 'fixture failure'; END; $$;
 CREATE TRIGGER fixture_abort BEFORE INSERT ON treatment_medications FOR EACH ROW WHEN (NEW.position=1) EXECUTE FUNCTION fail_second_medication()`);

  const result = await call(
    "POST",
    pet + "/treatments",
    a,
    courseData(),
  ).finally(async () => {
    await admin.pool.query(
      "DROP TRIGGER fixture_abort ON treatment_medications; DROP FUNCTION fail_second_medication()",
    );
  });
  assert.equal(result.status, 500);
  for (const table of [
    "treatments",
    "treatment_medications",
    "care_schedules",
    "care_occurrences",
  ]) {
    assert.equal(
      (await admin.pool.query("SELECT 1 FROM " + table)).rowCount,
      0,
    );
  }
});
