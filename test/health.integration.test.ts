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
