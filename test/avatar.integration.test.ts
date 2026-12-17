import { petResponses } from "../src/pets/contracts.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { z } from "zod";
import { createApp } from "../src/app.js";
import { Database } from "../src/database/database.js";
import { applyMigrations } from "../src/database/migrate.js";
import { cleanupAvatars } from "../src/attachments/avatars.js";
import type { AvatarStore } from "../src/attachments/storage.js";
import {
  integrationDatabaseUrl,
  testKey,
  fixtureEmail,
  password,
} from "./fixtures.js";

void test("private avatar lifecycle, failed upload, recovery and cascade cleanup", async (t) => {
  const url = integrationDatabaseUrl();
  const admin = new Database(url);
  t.after(() => admin.close());
  await applyMigrations(admin.pool);
  await admin.pool.query(
    "TRUNCATE accounts,auth_rate_limits,avatar_cleanup CASCADE",
  );
  const db = new Database(process.env.TEST_RUNTIME_DATABASE_URL ?? url);
  t.after(() => db.close());
  const objects = new Map<string, Buffer>();
  let broken = false;
  const store: AvatarStore = {
    async put(k, v) {
      if (broken && k.endsWith("thumb.webp")) throw Error("offline");
      objects.set(k, v);
    },
    async link(k) {
      assert(objects.has(k));
      return "https://example.test/" + k;
    },
    async remove(k) {
      if (broken) throw Error("offline");
      objects.delete(k);
    },
  };
  const app = await createApp({
    databaseUrl: process.env.TEST_RUNTIME_DATABASE_URL ?? url,
    secret: testKey,
    google: { verify: async () => null },
    avatarStore: store,
  });
  await app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  const base = (await app.getUrl()) + "/api/v1";
  const id = randomUUID();
  const pet = "/pets/" + id;
  const avatar = pet + "/avatar";
  const call = (
    method: string,
    path: string,
    token = "",
    body?: unknown,
    mime = "application/json",
  ) =>
    fetch(base + path, {
      method,
      headers: { "Content-Type": mime, Authorization: "Bearer " + token },
      body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body),
      redirect: "manual",
    });
  async function register(label: string) {
    const res = await call("POST", "/auth/register", "", {
      email: fixtureEmail(label),
      password,
    });
    const { token } = z.object({ token: z.string() }).parse(await res.json());
    assert.equal(
      (await call("POST", "/pets", token, { id, name: "Luna", species: "cat" }))
        .status,
      201,
    );
    return token;
  }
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
  broken = true;
  assert.equal((await put()).status, 503);
  assert.equal(await link(), old);
  broken = false;
  assert.equal((await put()).status, 200);
  assert.notEqual(await link(), old);
  assert.notEqual((await overview(a)).avatarVersion, version);
  const due = () => admin.pool.query("UPDATE avatar_cleanup SET due_at=now()");
  await due();
  broken = true;
  assert.equal((await cleanupAvatars(db, store)).failed, 2);
  broken = false;
  await due();
  assert.equal((await cleanupAvatars(db, store)).deleted, 2);
  assert.equal(objects.size, 2);
  assert.equal((await call("DELETE", avatar, a)).status, 204);
  assert.equal((await call("GET", avatar, a)).status, 404);
  assert.equal((await put()).status, 200);
  assert.equal((await call("DELETE", pet, a)).status, 204);
  await due();
  assert.equal((await cleanupAvatars(db, store)).deleted, 2);
  assert.equal(objects.size, 0);
});
