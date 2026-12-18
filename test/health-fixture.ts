import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { z } from "zod";
import { createApp } from "../src/app.js";
import { Database } from "../src/database/database.js";
import { applyMigrations } from "../src/database/migrate.js";

import type { AvatarStore } from "../src/attachments/storage.js";
import {
  integrationDatabaseUrl,
  testKey,
  fixtureEmail,
  password,
} from "./fixtures.js";

export async function healthFixture(t: TestContext) {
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
  const state: {
    broken: boolean;
    now: Date;
    beforePut?: () => Promise<void>;
  } = { broken: false, now: new Date("2026-12-17T06:41:00Z") };
  const store: AvatarStore = {
    async put(k, v) {
      await state.beforePut?.();
      if (state.broken && k.endsWith("thumb.webp")) throw Error("offline");
      objects.set(k, v);
    },
    async link(k) {
      assert(objects.has(k));
      return "https://example.test/" + k;
    },
    async remove(k) {
      if (state.broken) throw Error("offline");
      objects.delete(k);
    },
  };
  const app = await createApp({
    databaseUrl: process.env.TEST_RUNTIME_DATABASE_URL ?? url,
    secret: testKey,
    google: { verify: async () => null },
    avatarStore: store,
    careClock: async () => state.now,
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
      signal: AbortSignal.timeout(8000),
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
  return { call, admin, db, pet, avatar, register, objects, store, state };
}
