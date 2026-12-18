import { petResponses } from "../src/pets/contracts.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { cleanupAvatars } from "../src/attachments/avatars.js";
import { healthFixture } from "./health-fixture.js";
import { password } from "./fixtures.js";
void test("private avatar lifecycle, failed upload, recovery and cascade cleanup", async (t) => {
  const { call, admin, db, pet, avatar, register, objects, store, state } =
    await healthFixture(t);
  const a = await register("photo-a"),
    b = await register("photo-b");
  const image = await sharp({
    create: { width: 320, height: 280, channels: 3, background: "green" },
  })
    .withMetadata()
    .png()
    .toBuffer();
  const put = () => call("PUT", avatar, a, image, "image/png");
  assert.equal((await call("GET", avatar, a)).status, 404);
  assert.equal((await call("PUT", avatar, a, image, "image/jpeg")).status, 400);
  assert.equal(
    (await call("PUT", avatar, a, Buffer.alloc(10), "image/png")).status,
    400,
  );
  assert.equal(
    (
      await call(
        "PUT",
        avatar,
        a,
        Buffer.alloc(5 * 1024 * 1024 + 1),
        "image/png",
      )
    ).status,
    413,
  );
  assert.equal((await put()).status, 200);
  assert.equal(objects.size, 2);
  for (const [key, data] of objects) {
    const info = await sharp(data).metadata();
    assert.equal(info.format, "webp");
    assert.equal(info.exif, undefined);
    if (key.endsWith("thumb.webp")) assert.equal(info.width, 192);
  }
  const link = async () =>
    (await call("GET", avatar + "?size=thumb", a)).headers.get("location");
  const overview = async (token: string) =>
    petResponses.overview.parse(
      await (await call("GET", pet + "/overview", token)).json(),
    );
  const version = (await overview(a)).avatarVersion;
  assert(version);
  assert.equal((await overview(b)).avatarVersion, null);
  assert.equal((await overview(a)).latestWeight, null);
  const profile = { breed: "British Shorthair", sex: "female" };
  const updated = await call("PATCH", pet, a, profile);
  assert.equal(updated.status, 200);
  petResponses.pet.parse(await updated.json());
  assert.equal((await overview(a)).pet.breed, profile.breed);
  assert.equal((await overview(a)).pet.sex, profile.sex);
  assert.equal((await overview(b)).pet.breed, null);
  const weightId = randomUUID();
  assert.equal(
    (
      await call("POST", pet + "/weights", a, {
        id: weightId,
        weightGrams: 1800,
        measuredAt: "2025-01-01T10:00:00Z",
      })
    ).status,
    201,
  );
  assert.equal((await overview(a)).latestWeight?.weightGrams, 1800);
  assert.equal((await overview(b)).latestWeight, null);
  assert.equal(
    (await call("DELETE", pet + "/weights/" + weightId, a)).status,
    204,
  );
  assert.equal((await overview(a)).latestWeight, null);
  assert.equal(
    (await call("PATCH", pet, a, { breed: null, sex: null })).status,
    200,
  );
  assert.equal((await overview(a)).pet.breed, null);
  assert.equal((await overview(a)).pet.sex, null);
  const old = await link();
  assert(old?.endsWith("thumb.webp"));
  assert.equal((await call("GET", avatar, b)).status, 404);
  state.broken = true;
  assert.equal((await put()).status, 503);
  assert.equal(await link(), old);
  state.broken = false;
  assert.equal((await put()).status, 200);
  assert.notEqual(await link(), old);
  assert.notEqual((await overview(a)).avatarVersion, version);
  const due = () => admin.pool.query("UPDATE avatar_cleanup SET due_at=now()");
  await due();
  state.broken = true;
  assert.equal((await cleanupAvatars(db, store)).failed, 2);
  state.broken = false;
  await due();
  assert.equal((await cleanupAvatars(db, store)).deleted, 2);
  assert.equal(objects.size, 2);
  assert.equal((await call("DELETE", avatar, a)).status, 204);
  assert.equal((await call("GET", avatar, a)).status, 404);
  assert.equal((await put()).status, 200);
  assert.equal(
    (await call("DELETE", "/account", a, { method: "password", password }))
      .status,
    204,
  );
  await due();
  assert.equal((await cleanupAvatars(db, store)).deleted, 2);
  assert.equal(objects.size, 0);
});
