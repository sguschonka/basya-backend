import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createApp } from "../src/app.js";
import { authResponses } from "../src/auth/contracts.js";
import { careResponses } from "../src/care/contracts.js";
import { careTemplateList } from "../src/care/templates/catalog.js";
import {
  fixtureEmail,
  integrationDatabaseUrl,
  password,
  testKey,
} from "./fixtures.js";

const databaseUrl = integrationDatabaseUrl();
const runtimeUrl = process.env.TEST_RUNTIME_DATABASE_URL ?? databaseUrl;
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let base: string;

before(async () => {
  app = await createApp({
    databaseUrl: runtimeUrl,
    secret: testKey,
    google: { verify: async () => null },
    careClock: async () => new Date("2027-03-27T00:00:00Z"),
  });
  await app.listen(0, "127.0.0.1");
  base = (await app.getUrl()) + "/api/v1";
});
after(async () => {
  if (app) await app.close();
});

async function call(
  method: string,
  path: string,
  token?: string,
  data?: unknown,
) {
  const response = await fetch(base + path, {
    method,
    headers: {
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...(data === undefined ? {} : { "content-type": "application/json" }),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(12000),
  });
  const body: unknown =
    response.status === 204 ? undefined : await response.json();
  return { status: response.status, headers: response.headers, body };
}

async function owner() {
  const response = await call("POST", "/auth/register", undefined, {
    email: fixtureEmail("template-" + randomUUID()),
    password,
  });
  assert.equal(response.status, 201);
  return authResponses.session.parse(response.body).token;
}

async function pet(token: string) {
  const id = randomUUID();
  assert.equal(
    (
      await call("POST", "/pets", token, {
        id,
        name: "Synthetic catalog pet",
        species: "cat",
      })
    ).status,
    201,
  );
  return "/pets/" + id + "/care";
}

async function catalog(token: string) {
  const response = await call("GET", "/care/templates", token);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return careTemplateList.parse(response.body);
}

async function schedules(path: string, token: string) {
  const response = await call("GET", path + "/schedules", token);
  assert.equal(response.status, 200);
  return careResponses.schedules.parse(response.body);
}

async function calendar(path: string, token: string) {
  const response = await call(
    "GET",
    path + "/occurrences?from=2027-03-27&to=2027-03-29&timeZone=UTC",
    token,
  );
  assert.equal(response.status, 200);
  return careResponses.calendar.parse(response.body).items;
}

void test("the authenticated template catalog is documented, neutral and has no scheduling side effects", async () => {
  const anonymous = await call("GET", "/care/templates");
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("www-authenticate"), "Bearer");

  const token = await owner();
  const path = await pet(token);
  const first = await catalog(token);
  assert.deepEqual(
    first.templates.map(({ id, kind }) => [id, kind]),
    [
      ["feeding", "feeding"],
      ["coat-brushing", "care"],
      ["litter-box", "care"],
      ["vet-visit", "appointment"],
    ],
  );
  assert.deepEqual(await catalog(token), first);
  assert.deepEqual(await schedules(path, token), []);
  assert.deepEqual(await calendar(path, token), []);

  const spec = await call("GET", "/openapi.json");
  assert.equal(spec.status, 200);
  const doc = spec.body as {
    paths: Record<
      string,
      {
        get: { security: unknown; responses: Record<string, unknown> };
        post?: unknown;
      }
    >;
  };
  const operation = doc.paths["/care/templates"];
  assert.ok(operation);
  assert.deepEqual(operation.get.security, [{ session: [] }]);
  assert.ok(operation.get.responses["200"] && operation.get.responses["401"]);
  assert.equal(operation.post, undefined);

  assert.equal((await call("POST", "/auth/logout", token)).status, 204);
  assert.equal((await call("GET", "/care/templates", token)).status, 401);
});

void test("an editable template draft must explicitly schedule dates, and replay is scoped to its pet", async () => {
  const token = await owner();
  const [first, second] = await Promise.all([pet(token), pet(token)]);
  const other = await owner();
  const template = (await catalog(token)).templates.find(
    ({ id }) => id === "coat-brushing",
  );
  assert.ok(template);
  const copy = {
    id: randomUUID(),
    title: template.title + " после игры",
    kind: template.kind,
  };
  const incomplete = await call("POST", first + "/schedules", token, copy);
  assert.equal(incomplete.status, 400);
  assert.deepEqual(await schedules(first, token), []);
  const input = {
    ...copy,
    timeZone: "UTC",
    startsOn: "2027-03-27",
    recurrence: { kind: "once", times: ["16:00"] },
  };
  assert.equal(
    (await call("POST", first + "/schedules", other, input)).status,
    404,
  );
  const [created, replay] = await Promise.all([
    call("POST", first + "/schedules", token, input),
    call("POST", first + "/schedules", token, input),
  ]);
  assert.equal(created.status, 201);
  assert.equal(replay.status, 201);
  const schedule = careResponses.schedule.parse(created.body);
  assert.equal(schedule.title, copy.title);
  assert.equal(schedule.remind, false);
  assert.deepEqual(replay.body, schedule);
  assert.deepEqual(await schedules(first, token), [schedule]);
  assert.deepEqual(await schedules(second, token), []);

  const onSecond = await call("POST", second + "/schedules", token, {
    ...input,
    title: "Вычёсывание второго питомца",
    recurrence: { kind: "once", times: ["18:00"] },
  });
  assert.equal(onSecond.status, 201);
  assert.deepEqual(
    (await calendar(first, token)).map(({ localTime }) => localTime),
    ["16:00"],
  );
  assert.deepEqual(
    (await calendar(second, token)).map(({ localTime }) => localTime),
    ["18:00"],
  );
});

void test("a revised catalog entry can start a new draft without changing a saved schedule or its occurrence", async () => {
  const token = await owner();
  const path = await pet(token);
  const current = (await catalog(token)).templates.find(
    ({ id }) => id === "feeding",
  );
  assert.ok(current);
  const original = {
    id: randomUUID(),
    title: current.title + " утром",
    kind: current.kind,
    timeZone: "UTC",
    startsOn: "2027-03-27",
    recurrence: { kind: "once", times: ["07:00"] },
  };
  const first = await call("POST", path + "/schedules", token, original);
  assert.equal(first.status, 201);
  const saved = careResponses.schedule.parse(first.body);
  const initialOccurrence = await calendar(path, token);
  assert.equal(initialOccurrence.length, 1);

  // A normal catalog revision changes the proposed title for fresh drafts.
  // It has no persisted link or authority to replace an existing schedule.
  const updated = careTemplateList.parse({
    templates: [
      { ...current, version: current.version + 1, title: "Кормление питомца" },
    ],
  }).templates[0];
  assert.ok(updated);
  const draft = {
    ...original,
    id: randomUUID(),
    title: updated.title,
    kind: updated.kind,
    startsOn: "2027-03-28",
  };
  assert.deepEqual(await schedules(path, token), [saved]);
  assert.deepEqual(await calendar(path, token), initialOccurrence);
  assert.equal(
    (
      await call("POST", path + "/schedules", token, {
        ...draft,
        id: original.id,
      })
    ).status,
    409,
  );
  const confirmed = await call("POST", path + "/schedules", token, draft);
  assert.equal(confirmed.status, 201);
  const next = careResponses.schedule.parse(confirmed.body);
  assert.equal(next.title, updated.title);
  const records = await calendar(path, token);
  assert.equal(records.length, 2);
  assert.deepEqual(records[0], initialOccurrence[0]);
  assert.equal(records[1]?.scheduleId, next.id);
  assert.equal(records[1]?.localDate, "2027-03-28");
  assert.equal(records[1]?.title, updated.title);
  assert.deepEqual(
    (await schedules(path, token)).find(({ id }) => id === saved.id),
    saved,
  );
});
