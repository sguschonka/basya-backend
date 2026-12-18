import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import sharp from "sharp";
import { cleanupAvatars } from "../src/attachments/avatars.js";
import { healthHistory } from "../src/health/history/contracts.js";
import { medicalNote } from "../src/health/medical-notes/contracts.js";
import { password } from "./fixtures.js";
import { healthFixture } from "./health-fixture.js";

const input = () => ({
  id: randomUUID(),
  title: "Запись владельца",
  occurredOn: "2026-12-16",
  note: "Тестовая заметка.\nВторая строка.",
});

async function image() {
  return sharp({
    create: { width: 40, height: 32, channels: 3, background: "navy" },
  })
    .withMetadata()
    .png()
    .toBuffer();
}

function gate() {
  let open!: () => void;
  const waiting = new Promise<void>((done) => (open = done));
  return { waiting, open };
}

async function code(response: Response, expected: number, reason?: string) {
  assert.equal(response.status, expected);
  assert.equal(response.headers.has("location"), false);
  if (reason) assert.deepEqual(await response.json(), { code: reason });
}

void test("medical notes are versioned, pet-scoped and have one sanitized private photo", async (t) => {
  const { call, register, pet, admin, db, store, objects, state } =
    await healthFixture(t);
  const a = await register("medical-a");
  const b = await register("medical-b");
  const raw = await image();
  const record = input();
  const entries = pet + "/medical-notes";
  const detail = entries + "/" + record.id;
  const photo = detail + "/photo";
  const another = "/pets/" + randomUUID();
  const no = another + "/medical-notes/" + record.id;
  await code(
    await call("POST", "/pets", a, {
      id: another.split("/").at(-1),
      name: "Synthetic peer pet",
      species: "dog",
    }),
    201,
  );
  const created = await call("POST", entries, a, record);
  assert.equal(created.status, 201);
  const parsed = medicalNote.parse(await created.json());
  assert.deepEqual(parsed, { ...record, version: 1, photoVersion: null });
  const same = await call("POST", entries, a, record);
  assert.equal(same.status, 201);
  assert.deepEqual(await same.json(), parsed);
  await code(
    await call("POST", entries, a, { ...record, title: "Different" }),
    409,
    "MEDICAL_NOTE_CREATE_CONFLICT",
  );
  await code(
    await call("POST", entries, a, { ...input(), note: "x".repeat(2001) }),
    400,
    "INVALID_INPUT",
  );
  await code(
    await call("POST", entries, a, { ...input(), ownerId: randomUUID() }),
    400,
    "INVALID_INPUT",
  );
  await code(
    await call("POST", entries, a, { ...input(), occurredOn: "2026-02-29" }),
    400,
    "INVALID_INPUT",
  );
  await code(
    await call("POST", entries, a, { ...input(), note: "x\u0000y" }),
    400,
    "INVALID_INPUT",
  );
  for (const [method, tail, body] of [
    ["GET", "", undefined],
    ["PATCH", "", { expectedVersion: 1, title: "Denied" }],
    ["DELETE", "", undefined],
    ["GET", "/photo", undefined],
    ["PUT", "/photo", raw],
    ["DELETE", "/photo", undefined],
  ] as const) {
    await code(
      await call(
        method,
        detail + tail,
        b,
        body,
        body === raw ? "image/png" : undefined,
      ),
      404,
    );
    await code(
      await call(
        method,
        no + tail,
        a,
        body,
        body === raw ? "image/png" : undefined,
      ),
      404,
    );
  }
  assert.equal(objects.size, 0);
  const edit = await call("PATCH", detail, a, {
    expectedVersion: 1,
    note: null,
  });
  assert.equal(edit.status, 200);
  assert.deepEqual(await edit.json(), { ...parsed, note: null, version: 2 });
  await code(
    await call("PATCH", detail, a, { expectedVersion: 1, title: "Stale" }),
    409,
    "MEDICAL_NOTE_VERSION_CONFLICT",
  );
  await code(
    await call("PATCH", detail, a, { expectedVersion: 2 }),
    400,
    "INVALID_INPUT",
  );
  // The same row identifier inside B's own pet is not A's record.
  await code(
    await call("POST", entries, b, { ...record, note: "Other account" }),
    201,
  );
  assert.equal(
    medicalNote.parse(await (await call("GET", detail, b)).json()).note,
    "Other account",
  );

  await code(
    await call("PUT", photo, a, raw, "image/jpeg"),
    400,
    "INVALID_INPUT",
  );
  await code(
    await call("PUT", photo, a, Buffer.alloc(5 * 1024 * 1024 + 1), "image/png"),
    413,
    "BODY_TOO_LARGE",
  );
  await code(
    await call("PUT", photo, a, raw, "application/octet-stream"),
    415,
    "AVATAR_MEDIA_TYPE",
  );
  const upload = await call("PUT", photo, a, raw, "image/png");
  assert.equal(upload.status, 200);
  const version = ((await upload.json()) as { avatarVersion: string })
    .avatarVersion;
  const photoRead = await call("GET", photo + "?size=thumb", a);
  assert.equal(photoRead.status, 302);
  assert.equal(photoRead.headers.get("cache-control"), "no-store");
  assert.equal(photoRead.headers.get("referrer-policy"), "no-referrer");
  const link = photoRead.headers.get("location");
  assert(link?.startsWith("https://example.test/"));
  assert.equal(objects.size, 2);
  for (const [key, data] of objects) {
    const rendered = await sharp(data).metadata();
    assert.equal(rendered.format, "webp");
    assert.equal(rendered.exif, undefined);
    if (key.endsWith("thumb.webp")) assert.equal(rendered.width, 192);
  }
  const metadata = await call("GET", detail, a);
  assert.equal(metadata.headers.get("cache-control"), "no-store");
  assert.deepEqual(medicalNote.parse(await metadata.json()), {
    ...parsed,
    note: null,
    version: 2,
    photoVersion: version,
  });
  await code(await call("GET", photo, b), 404, "AVATAR_NOT_FOUND");
  await code(await call("GET", photo), 401);
  state.broken = true;
  await code(
    await call("PUT", photo, a, raw, "image/png"),
    503,
    "AVATAR_STORAGE_UNAVAILABLE",
  );
  state.broken = false;
  assert.equal(
    (await call("GET", photo + "?size=thumb", a)).headers.get("location"),
    link,
  );
  await admin.pool.query("UPDATE avatar_cleanup SET due_at=now()");
  assert.deepEqual(await cleanupAvatars(db, store), { deleted: 1, failed: 0 });
  assert.equal(objects.size, 2);

  const schedules = await admin.pool.query("SELECT id FROM care_schedules");
  assert.equal(schedules.rowCount, 0);
  await code(await call("DELETE", pet, a), 204);
  assert.equal((await call("GET", detail, a)).status, 200);
  assert.equal((await call("GET", photo, a)).status, 302);
  for (const [method, path, body] of [
    ["POST", entries, input()],
    ["PATCH", detail, { expectedVersion: 2, note: "No" }],
    ["DELETE", detail, undefined],
    ["PUT", photo, raw],
    ["DELETE", photo, undefined],
  ] as const) {
    await code(
      await call(method, path, a, body, body === raw ? "image/png" : undefined),
      409,
      "PET_ARCHIVED",
    );
  }
  const after = await call(
    "GET",
    pet + "/health/history?from=2026-12-16&to=2026-12-16&timeZone=UTC",
    a,
  );
  assert.deepEqual(healthHistory.parse(await after.json()).items, [
    {
      kind: "note",
      id: record.id,
      date: record.occurredOn,
      title: record.title,
      hasPhoto: true,
    },
  ]);

  await code(
    await call("DELETE", "/account", a, { method: "password", password }),
    204,
  );
  await code(await call("GET", detail, a), 401);
  assert.equal((await call("GET", detail, b)).status, 200);
  await admin.pool.query("UPDATE avatar_cleanup SET due_at=now()");
  assert.deepEqual(await cleanupAvatars(db, store), { deleted: 1, failed: 0 });
  assert.equal(objects.size, 0);
});

void test("deleting a note rejects its delayed writes and cleans an in-flight photo", async (t) => {
  const { call, register, pet, admin, db, store, objects, state } =
    await healthFixture(t);
  const a = await register("medical-race");
  const b = await register("medical-race-other");
  const draft = input();
  const notes = pet + "/medical-notes";
  const note = notes + "/" + draft.id;
  const photo = note + "/photo";
  const raw = await image();
  await code(await call("POST", notes, a, draft), 201);
  await code(await call("PUT", photo, a, raw, "image/png"), 200);
  const staged = gate();
  const resume = gate();
  state.beforePut = async () => {
    staged.open();
    await resume.waiting;
  };
  const replacement = call("PUT", photo, a, raw, "image/png");
  try {
    await Promise.race([
      staged.waiting,
      replacement.then(() => assert.fail("upload did not reach fake storage")),
    ]);
    await code(await call("DELETE", note, a), 204);
    await code(
      await call("POST", notes, a, draft),
      409,
      "MEDICAL_NOTE_RETIRED",
    );
    await code(
      await call("POST", notes, a, { ...draft, title: "New content" }),
      409,
      "MEDICAL_NOTE_RETIRED",
    );
    await code(
      await call("PATCH", note, a, {
        expectedVersion: 1,
        title: "Stale patch",
      }),
      404,
      "MEDICAL_NOTE_NOT_FOUND",
    );
    await code(await call("POST", notes, b, draft), 201);
  } finally {
    resume.open();
  }
  await code(await replacement, 404);
  await code(await call("GET", note, a), 404, "MEDICAL_NOTE_NOT_FOUND");
  await code(await call("GET", photo, a), 404);
  const other = await call("GET", note, b);
  assert.equal(other.status, 200);
  assert.deepEqual(medicalNote.parse(await other.json()), {
    ...draft,
    version: 1,
    photoVersion: null,
  });
  assert.deepEqual(
    Object.keys(
      (
        await admin.pool.query(
          "SELECT * FROM medical_note_tombstones WHERE id=$1",
          [draft.id],
        )
      ).rows[0]!,
    ).sort(),
    ["id", "owner_id", "pet_id"],
  );
  assert.equal(objects.size, 4);
  await admin.pool.query("UPDATE avatar_cleanup SET due_at=now()");
  assert.deepEqual(await cleanupAvatars(db, store), { deleted: 2, failed: 0 });
  assert.equal(objects.size, 0);
  await code(
    await call("DELETE", "/account", a, { method: "password", password }),
    204,
  );
  assert.equal(
    (
      await admin.pool.query(
        "SELECT 1 FROM medical_note_tombstones WHERE id=$1",
        [draft.id],
      )
    ).rowCount,
    0,
  );
  assert.equal((await call("GET", note, b)).status, 200);
});

for (const later of ["clear", "put"] as const) {
  void test(
    "a committed note-photo " +
      later +
      " wins over an earlier in-flight upload",
    async (t) => {
      const { call, register, pet, admin, db, store, objects, state } =
        await healthFixture(t);
      const owner = await register("medical-photo-race");
      const draft = input();
      const notes = pet + "/medical-notes";
      const photo = notes + "/" + draft.id + "/photo";
      const raw = await image();
      await code(await call("POST", notes, owner, draft), 201);
      await code(await call("GET", photo, owner), 404, "AVATAR_NOT_FOUND");
      const staged = gate();
      const resume = gate();
      state.beforePut = async () => {
        staged.open();
        await resume.waiting;
      };
      const early = call("PUT", photo, owner, raw, "image/png");
      let newerLink: string | null = null;
      try {
        await Promise.race([
          staged.waiting,
          early.then(() =>
            assert.fail("early upload did not reach fake storage"),
          ),
        ]);
        if (later === "clear") {
          await code(await call("DELETE", photo, owner), 204);
          await code(await call("DELETE", photo, owner), 204);
        } else {
          delete state.beforePut;
          await code(await call("PUT", photo, owner, raw, "image/png"), 200);
          const get = await call("GET", photo, owner);
          assert.equal(get.status, 302);
          newerLink = get.headers.get("location");
          assert(newerLink);
        }
      } finally {
        resume.open();
      }
      await code(await early, 409, "MEDICAL_NOTE_PHOTO_CONFLICT");
      const after = await call("GET", photo, owner);
      if (later === "clear") await code(after, 404, "AVATAR_NOT_FOUND");
      else {
        assert.equal(after.status, 302);
        assert.equal(after.headers.get("location"), newerLink);
      }
      await admin.pool.query("UPDATE avatar_cleanup SET due_at=now()");
      assert.deepEqual(await cleanupAvatars(db, store), {
        deleted: 1,
        failed: 0,
      });
      assert.equal(objects.size, later === "clear" ? 0 : 2);
    },
  );
}

void test("health history has DST-correct dates, bounded stable pages and no draft/private details", async (t) => {
  const { call, register, pet, state, admin } = await healthFixture(t);
  const a = await register("timeline-a");
  const b = await register("timeline-b");
  state.now = new Date("2027-03-29T14:00:00Z");
  const date = "2027-03-28";
  const synthetic = "Never in the timeline";
  const sharedId = randomUUID();
  const future = randomUUID();
  const inside = "2027-03-27T23:00:00.000Z";
  const outside = randomUUID();
  const earlier = randomUUID();
  const generated = Array.from({ length: 50 }, randomUUID);
  const aAccount = (await (await call("GET", "/account", a)).json()) as {
    id: string;
  };
  const inputVaccine = { name: "Synthetic given", timeZone: "UTC" };
  const course = {
    name: "Synthetic course",
    timeZone: "UTC",
    endsOn: "2027-04-03",
    medications: [
      { name: "Synthetic medicine", dosage: synthetic, times: ["21:00"] },
    ],
  };
  for (const [path, body] of [
    [
      "/medical-notes",
      { ...input(), id: sharedId, occurredOn: date, note: synthetic },
    ],
    [
      "/vaccinations",
      { ...inputVaccine, id: sharedId, givenOn: date, next: null },
    ],
    [
      "/vaccinations",
      {
        ...inputVaccine,
        id: future,
        givenOn: null,
        next: { date: "2027-04-01", time: "09:00" },
      },
    ],
    ["/treatments", { ...course, id: sharedId, startsOn: date }],
    ["/treatments", { ...course, id: future, startsOn: "2027-04-01" }],
    [
      "/weights",
      {
        id: sharedId,
        weightGrams: 1325,
        measuredAt: inside,
        comment: synthetic,
      },
    ],
    [
      "/weights",
      {
        id: earlier,
        weightGrams: 1300,
        measuredAt: "2027-03-27T22:59:59.999Z",
      },
    ],
    [
      "/weights",
      {
        id: outside,
        weightGrams: 1400,
        measuredAt: "2027-03-28T22:00:00.000Z",
      },
    ],
  ] as const)
    await code(await call("POST", pet + path, a, body), 201);
  await admin.pool.query(
    "INSERT INTO medical_notes(owner_id,pet_id,id,occurred_on,title) " +
      "SELECT $1,$2,id,$3,'Synthetic batch' FROM unnest($4::uuid[]) id",
    [aAccount.id, pet.split("/").at(-1), date, generated],
  );
  const query = (from: string, to: string, zone = "Europe/Warsaw") =>
    pet +
    "/health/history?" +
    new URLSearchParams({ from, to, timeZone: zone }).toString();
  const exactly = query(date, date);
  const first = healthHistory.parse(
    await (await call("GET", exactly, a)).json(),
  );
  assert.equal(first.items.length, 50);
  assert(first.nextCursor);
  const after = "&after=" + first.nextCursor;
  const second = healthHistory.parse(
    await (await call("GET", exactly + after, a)).json(),
  );
  assert.equal(second.nextCursor, null);
  const merged = [...first.items, ...second.items];
  assert.equal(merged.length, 54);
  assert(merged.every((row) => row.date === date));
  assert.deepEqual(
    merged.slice(0, 51).map((row) => row.id),
    [...generated, sharedId].sort().reverse(),
  );
  assert.deepEqual(merged.slice(-3), [
    {
      id: sharedId,
      kind: "vaccination",
      date,
      title: "Synthetic given",
      hasPhoto: false,
    },
    { id: sharedId, kind: "treatment", date, title: "Synthetic course" },
    {
      id: sharedId,
      kind: "weight",
      date,
      measuredAt: inside,
      weightGrams: 1325,
    },
  ]);
  assert(!JSON.stringify(merged).includes(synthetic));
  const dateWindow = query(date, "2027-04-01");
  const broad = healthHistory.parse(
    await (await call("GET", dateWindow, a)).json(),
  );
  assert(broad.nextCursor);
  const broadTail = healthHistory.parse(
    await (
      await call("GET", dateWindow + "&after=" + broad.nextCursor, a)
    ).json(),
  );
  assert(
    ![...broad.items, ...broadTail.items].some((row) => row.id === future),
  );
  assert.deepEqual(
    healthHistory.parse(await (await call("GET", exactly, b)).json()),
    { items: [], nextCursor: null },
  );
  await code(await call("GET", exactly + after, b), 400, "INVALID_INPUT");
  for (const wrong of [
    query(date, date, "UTC") + after,
    query("2027-03-27", date) + after,
    query("2027-02-29", date),
    query("2027-01-25", date),
    query(date, "2027-03-27"),
    query(date, date, "Bad/Zone"),
    exactly + "&after=zzz",
    exactly + "&unknown=1",
  ])
    await code(await call("GET", wrong, a), 400, "INVALID_INPUT");
  assert.equal(
    (await call("GET", query("2027-01-26", "2027-03-28"), a)).status,
    200,
  );
  await code(await call("GET", exactly), 401);
});
