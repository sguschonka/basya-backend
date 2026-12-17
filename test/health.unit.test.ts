import assert from "node:assert/strict";
import { test } from "node:test";
import { sparkline } from "../src/health/summary.js";
import { treatmentCreate } from "../src/health/contracts.js";
import { randomUUID } from "node:crypto";
void test("sparkline preserves first, last and order", () => {
  for (let n = 0; n < 100; n++) {
    const data = Array.from({ length: n }, (_, i) => i);
    const points = sparkline(data);
    assert.equal(points.length, Math.min(n, 7));
    assert.equal(points[0], data[0]);
    assert.equal(points.at(-1), data.at(-1));
    assert(points.every((v, i) => !i || points[i - 1]! < v));
  }
});
void test("manual medication schedules reject duplicate times and reversed periods", () => {
  const med = { name: "Synthetic", dosage: "user input", times: ["12:00"] };
  const input = {
    id: randomUUID(),
    name: "Synthetic",
    medications: [med],
    startsOn: "2026-12-01",
    endsOn: null,
    timeZone: "UTC",
  };
  assert(treatmentCreate.safeParse(input).success);
  assert(
    !treatmentCreate.safeParse({ ...input, endsOn: "2026-11-30" }).success,
  );
  assert(
    !treatmentCreate.safeParse({
      ...input,
      medications: [{ ...med, times: ["12:00", "12:00"] }],
    }).success,
  );
});
