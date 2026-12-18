import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import sharp from "sharp";
import { cleanupAvatars } from "../src/attachments/avatars.js";
import { careResponses } from "../src/care/contracts.js";
import { extendCareSchedules } from "../src/care/materialize.js";
import {
  CareReminderRunner,
  type ReminderResult,
} from "../src/care/reminders.js";
import { petResponses } from "../src/pets/contracts.js";
import { healthFixture } from "./health-fixture.js";

const png = () =>
  sharp({ create: { width: 40, height: 32, channels: 3, background: "green" } })
    .png()
    .toBuffer();
const closedGate = () => {
  let release!: () => void;
  const promise = new Promise<void>((done) => (release = done));
  return { promise, release };
};

async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.deepEqual(await response.json(), { code });
  assert.equal(response.headers.has("location"), false);
}

void test("archive keeps owned profile and private avatar, and never touches a second owner", async (t) => {
  const { call, register, pet, avatar, objects, state } =
    await healthFixture(t);
  // The stock fixture deliberately reuses the same pet UUID for both owners.
  const a = await register("archive-owner");
  const b = await register("archive-other");
  const image = await png();
  const birthDate = "2026-10-03";
  const profile = { birthDate, breed: "Synthetic breed", sex: "female" };
  const unique = { id: randomUUID(), name: "A only", species: "cat" };
  const uniquePet = "/pets/" + unique.id;
  assert.equal((await call("POST", "/pets", a, unique)).status, 201);
  assert.equal((await call("PATCH", pet, a, profile)).status, 200);
  assert.equal((await call("PUT", avatar, a, image, "image/png")).status, 200);
  assert.equal((await call("PUT", avatar, b, image, "image/png")).status, 200);
  assert.equal(objects.size, 4);
  const read = async (token: string) =>
    petResponses.overview.parse(
      await (await call("GET", pet + "/overview", token)).json(),
    );
  const ownerBefore = await read(a);
  const otherBefore = await read(b);
  assert.deepEqual(
    {
      birthDate: ownerBefore.pet.birthDate,
      breed: ownerBefore.pet.breed,
      sex: ownerBefore.pet.sex,
    },
    profile,
  );
  assert.notEqual(ownerBefore.avatarVersion, otherBefore.avatarVersion);
  assert.equal(otherBefore.pet.breed, null);
  assert.equal(ownerBefore.pet.archivedAt, undefined);
  const linkBefore = await call("GET", avatar + "?size=thumb", a);
  assert.equal(linkBefore.status, 302);
  assert.equal(linkBefore.headers.get("cache-control"), "no-store");

  async function foreignCannotReachUniquePet() {
    for (const [method, subpath, body] of [
      ["GET", "", undefined],
      ["GET", "/overview", undefined],
      ["PATCH", "", { name: "Denied" }],
      ["DELETE", "", undefined],
      ["GET", "/avatar", undefined],
      ["PUT", "/avatar", image],
      ["DELETE", "/avatar", undefined],
    ] as const) {
      await expectError(
        await call(
          method,
          uniquePet + subpath,
          b,
          body,
          body === image ? "image/png" : undefined,
        ),
        404,
        "PET_NOT_FOUND",
      );
    }
  }
  await foreignCannotReachUniquePet();
  assert.equal((await call("DELETE", uniquePet, a)).status, 204);
  await foreignCannotReachUniquePet();

  const first = state.now.toISOString();
  assert.equal((await call("DELETE", pet, a)).status, 204);
  state.now = new Date("2026-12-17T08:00:00Z");
  assert.equal((await call("DELETE", pet, a)).status, 204);
  assert.deepEqual(await (await call("GET", "/pets", a)).json(), []);
  const archived = petResponses.pets.parse(
    await (await call("GET", "/pets?status=archived", a)).json(),
  );
  assert.equal(archived.length, 2);
  assert(archived.every((row) => row.archivedAt === first));
  const ownerAfter = await read(a);
  assert.deepEqual(ownerAfter, {
    ...ownerBefore,
    pet: { ...ownerBefore.pet, archivedAt: first, updatedAt: first },
  });
  const detail = await call("GET", pet, a);
  assert.equal(detail.status, 200);
  assert.equal(
    petResponses.pet.parse(await detail.json()).birthDate,
    birthDate,
  );
  assert.deepEqual(await read(b), otherBefore);
  assert.equal(
    petResponses.pets.parse(
      await (await call("GET", "/pets?status=active", b)).json(),
    ).length,
    1,
  );
  assert.deepEqual(
    await (await call("GET", "/pets?status=archived", b)).json(),
    [],
  );
  assert.equal((await call("GET", "/pets?status=all", a)).status, 400);
  const linkAfter = await call("GET", avatar + "?size=thumb", a);
  assert.equal(linkAfter.status, 302);
  assert.equal(
    linkAfter.headers.get("location"),
    linkBefore.headers.get("location"),
  );
  assert.equal(objects.size, 4);
  await expectError(
    await call("PATCH", pet, a, { name: "New" }),
    409,
    "PET_ARCHIVED",
  );
  await expectError(
    await call("PUT", avatar, a, image, "image/png"),
    409,
    "PET_ARCHIVED",
  );
  await expectError(await call("DELETE", avatar, a), 409, "PET_ARCHIVED");
  await expectError(
    await call("POST", "/pets", a, unique),
    409,
    "PET_ARCHIVED",
  );
  assert.equal(
    (await call("PATCH", pet, b, { name: "Still active" })).status,
    200,
  );
});

void test("archive retains health, historical outcomes and evidence while future work stops", async (t) => {
  const { call, db, admin, register, pet, state } = await healthFixture(t);
  const token = await register("archive-history");
  const vaccine = {
    id: randomUUID(),
    name: "Synthetic vaccine",
    timeZone: "UTC",
    givenOn: "2026-12-16",
    next: { date: "2026-12-18", time: "09:00" },
  };
  const treatment = {
    id: randomUUID(),
    name: "Synthetic treatment",
    timeZone: "UTC",
    startsOn: "2026-12-17",
    endsOn: "2026-12-19",
    medications: [
      { name: "Synthetic entry", dosage: "Owner entry", times: ["12:00"] },
    ],
  };
  const weight = {
    id: randomUUID(),
    weightGrams: 1325,
    measuredAt: "2026-12-16T12:00:00Z",
  };
  const schedule = {
    id: randomUUID(),
    title: "Synthetic checks",
    kind: "care",
    timeZone: "UTC",
    startsOn: "2026-12-17",
    recurrence: { kind: "daily", times: ["07:00", "07:05", "10:00"] },
    remind: true,
  };
  for (const [part, body] of [
    ["/vaccinations", vaccine],
    ["/treatments", treatment],
    ["/weights", weight],
    ["/care/schedules", schedule],
  ] as const) {
    assert.equal(
      (await call("POST", pet + part, token, body)).status,
      201,
      part,
    );
  }
  const photo = pet + "/vaccinations/" + vaccine.id + "/photo";
  const image = await png();
  assert.equal(
    (await call("PUT", photo, token, image, "image/png")).status,
    200,
  );
  const signed = (await call("GET", photo, token)).headers.get("location");
  assert(signed);
  const calendarPath =
    pet +
    "/care/occurrences?from=2026-12-17&to=2026-12-18&timeZone=UTC&details=actions";
  async function calendar() {
    return careResponses.calendarWithActions.parse(
      await (await call("GET", calendarPath, token)).json(),
    ).items;
  }
  const items = await calendar();
  const first = items.find(
    (item) => item.scheduleId === schedule.id && item.localTime === "07:00",
  )!;
  const second = items.find(
    (item) => item.scheduleId === schedule.id && item.localTime === "07:05",
  )!;
  const outcome = (id: string) => pet + "/care/occurrences/" + id + "/outcome";
  const actionHistory = (id: string) =>
    pet + "/care/occurrences/" + id + "/actions";
  state.now = new Date("2026-12-17T07:06:00Z");
  assert.equal(
    (await call("PUT", outcome(first.id), token, { status: "done" })).status,
    200,
  );
  assert.equal(
    (await call("PUT", outcome(second.id), token, { status: "skipped" }))
      .status,
    200,
  );
  const oldHistory: unknown = await (
    await call("GET", actionHistory(first.id), token)
  ).json();
  const oldVaccines: unknown = await (
    await call("GET", pet + "/vaccinations", token)
  ).json();
  const oldWeights: unknown = await (
    await call("GET", pet + "/weights", token)
  ).json();
  const oldTreatments = (await (
    await call("GET", pet + "/treatments", token)
  ).json()) as { id: string }[];
  assert.equal(oldTreatments[0]?.id, treatment.id);

  assert.equal((await call("DELETE", pet, token)).status, 204);
  assert.deepEqual(
    await (await call("GET", pet + "/weights", token)).json(),
    oldWeights,
  );
  assert.deepEqual(
    await (await call("GET", pet + "/vaccinations", token)).json(),
    oldVaccines,
  );
  assert.equal(
    (await call("GET", photo, token)).headers.get("location"),
    signed,
  );
  assert.deepEqual(
    await (await call("GET", actionHistory(first.id), token)).json(),
    oldHistory,
  );
  assert.equal(
    (await call("GET", pet + "/treatments/" + treatment.id, token)).status,
    200,
  );
  assert.deepEqual(
    (await calendar()).map(({ status, action }) => ({ status, action })),
    ["done", "skipped"].map((status) => ({
      status,
      action: {
        revision: 1,
        canUndo: false,
        canSnooze: false,
        canReschedule: false,
      },
    })),
  );
  assert.deepEqual(
    await (await call("GET", pet + "/care/schedules", token)).json(),
    [],
  );
  const today = careResponses.today.parse(
    await (await call("GET", pet + "/care/today?timeZone=UTC", token)).json(),
  );
  assert.deepEqual(today.progress, {
    total: 0,
    done: 0,
    skipped: 0,
    pending: 0,
  });

  for (const [method, path, body] of [
    ["PUT", outcome(first.id), { status: "skipped" }],
    [
      "POST",
      actionHistory(first.id),
      { kind: "undo-outcome", commandId: randomUUID(), expectedRevision: 1 },
    ],
    ["POST", pet + "/care/schedules", { ...schedule, id: randomUUID() }],
    ["POST", pet + "/weights", { ...weight, id: randomUUID() }],
    ["PATCH", pet + "/weights/" + weight.id, { weightGrams: 1330 }],
    ["DELETE", pet + "/weights/" + weight.id, undefined],
    ["DELETE", photo, undefined],
    ["DELETE", pet + "/vaccinations/" + vaccine.id, undefined],
    ["POST", pet + "/treatments/" + treatment.id + "/stop", undefined],
  ] as const) {
    await expectError(
      await call(method, path, token, body),
      409,
      "PET_ARCHIVED",
    );
  }

  const future = await admin.pool.query<{
    status: string;
    reminder_state: string;
  }>(
    "SELECT status,reminder_state FROM care_occurrences WHERE scheduled_at>$1 AND pet_id=$2",
    [state.now, pet.split("/").at(-1)],
  );
  assert(future.rows.length > 3);
  assert(
    future.rows.every(
      ({ status, reminder_state }) =>
        status === "cancelled" && reminder_state === "stopped",
    ),
  );
  state.now = new Date("2026-12-18T09:01:00Z");
  let sends = 0;
  const runner = new CareReminderRunner(
    db,
    {
      async send() {
        sends++;
        return "accepted";
      },
    },
    async () => state.now,
  );
  assert.equal(await runner.tick(), 0);
  assert.equal(sends, 0);
  state.now = new Date("2027-04-17T08:00:00Z");
  assert.equal(await extendCareSchedules(db, async () => state.now), 0);
});

for (const result of ["accepted", "retryable-rejected"] as const) {
  void test(
    "an already claimed reminder stays honest after archive: " + result,
    async (t) => {
      const { call, db, register, pet, state, admin } = await healthFixture(t);
      const token = await register("archive-running");
      const id = randomUUID();
      assert.equal(
        (
          await call("POST", pet + "/care/schedules", token, {
            id,
            title: "Synthetic held reminder",
            kind: "feeding",
            timeZone: "UTC",
            startsOn: "2026-12-17",
            recurrence: { kind: "once", times: ["07:00"] },
            remind: true,
          })
        ).status,
        201,
      );
      state.now = new Date("2026-12-17T07:01:00Z");
      const claimed = closedGate();
      const reply = closedGate();
      let count = 0;
      const runner = new CareReminderRunner(
        db,
        {
          async send(): Promise<ReminderResult> {
            count++;
            claimed.release();
            await reply.promise;
            return result;
          },
        },
        async () => state.now,
      );
      const row = async () =>
        (
          await admin.pool.query(
            "SELECT status,reminder_state,reminder_attempt,reminder_retry_blocked FROM care_occurrences WHERE schedule_id=$1",
            [id],
          )
        ).rows[0];
      const tick = runner.tick();
      try {
        await Promise.race([
          claimed.promise,
          tick.then(() => assert.fail("Reminder finished without a claim")),
        ]);
        assert.equal((await row())?.reminder_state, "sending");
        assert.equal((await call("DELETE", pet, token)).status, 204);
        assert.deepEqual(await row(), {
          status: "pending",
          reminder_state: "sending",
          reminder_attempt: 1,
          reminder_retry_blocked: true,
        });
      } finally {
        reply.release();
        await tick;
      }
      assert.deepEqual(await row(), {
        status: "pending",
        reminder_state: result === "accepted" ? "sent" : "stopped",
        reminder_attempt: 1,
        reminder_retry_blocked: true,
      });
      state.now = new Date("2026-12-17T07:06:00Z");
      assert.equal(await runner.tick(), 0);
      assert.equal(count, 1);
    },
  );
}

void test("archive wins against a held avatar replacement and staged objects clean up", async (t) => {
  const { call, db, register, admin, pet, avatar, objects, state, store } =
    await healthFixture(t);
  const token = await register("archive-upload");
  const image = await png();
  assert.equal(
    (await call("PUT", avatar, token, image, "image/png")).status,
    200,
  );
  const oldObjects = [...objects.keys()].sort();
  const oldLink = (await call("GET", avatar, token)).headers.get("location");
  assert(oldLink);
  const started = closedGate();
  const resume = closedGate();
  state.beforePut = async () => {
    started.release();
    await resume.promise;
  };
  const upload = call("PUT", avatar, token, image, "image/png");
  try {
    await Promise.race([
      started.promise,
      upload.then(() =>
        assert.fail("Replacement finished without entering fake storage"),
      ),
    ]);
    assert.equal((await call("DELETE", pet, token)).status, 204);
  } finally {
    resume.release();
  }
  await expectError(await upload, 409, "PET_ARCHIVED");
  assert.equal(
    (await call("GET", avatar, token)).headers.get("location"),
    oldLink,
  );
  assert.equal(objects.size, 4);
  await admin.pool.query("UPDATE avatar_cleanup SET due_at=now()");
  assert.deepEqual(await cleanupAvatars(db, store), { deleted: 1, failed: 0 });
  assert.deepEqual([...objects.keys()].sort(), oldObjects);
});
