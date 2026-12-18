import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  CareReminderRunner,
  type ReminderResult,
} from "../src/care/reminders.js";
import { healthFixture } from "./health-fixture.js";

function gate() {
  let open!: () => void;
  const waiting = new Promise<void>((done) => (open = done));
  return { waiting, open };
}

for (const change of [
  "edit vaccine",
  "delete vaccine",
  "stop treatment",
] as const) {
  void test(
    change +
      " while the linked reminder is in flight cannot recreate or retry it",
    async (t) => {
      const { admin, db, call, pet, register, state } = await healthFixture(t);
      const owner = await register("health-queued-change");
      const id = randomUUID();
      const treatment = change === "stop treatment";
      const collection = pet + (treatment ? "/treatments" : "/vaccinations");
      const result = await call(
        "POST",
        collection,
        owner,
        treatment
          ? {
              id,
              name: "Synthetic treatment",
              timeZone: "UTC",
              startsOn: "2026-12-17",
              endsOn: "2026-12-19",
              medications: [
                { name: "Owner entry", dosage: "Synthetic", times: ["07:00"] },
              ],
            }
          : {
              id,
              name: "Synthetic vaccine",
              timeZone: "UTC",
              givenOn: "2026-12-16",
              next: { date: "2026-12-17", time: "07:00" },
            },
      );
      assert.equal(result.status, 201);
      const first = (await result.json()) as {
        scheduleId?: string;
        medications?: { scheduleId: string }[];
      };
      const oldSchedule = treatment
        ? first.medications![0]!.scheduleId
        : first.scheduleId!;
      const pending = gate();
      const finish = gate();
      const sent: string[] = [];
      const rider = new CareReminderRunner(
        db,
        {
          async send(reminder): Promise<ReminderResult> {
            sent.push(reminder.occurrenceId);
            if (sent.length > 1) return "accepted";
            pending.open();
            await finish.waiting;
            return change === "edit vaccine" ? "unknown" : "retryable-rejected";
          },
        },
        async () => state.now,
      );
      const row = async () =>
        (
          await admin.pool.query(
            "SELECT id,status,reminder_state,reminder_attempt,reminder_retry_blocked FROM care_occurrences " +
              "WHERE schedule_id=$1 ORDER BY scheduled_at LIMIT 1",
            [oldSchedule],
          )
        ).rows[0];
      state.now = new Date("2026-12-17T07:01:00Z");
      const tick = rider.tick();
      let successor: string | undefined = undefined;
      try {
        await Promise.race([
          pending.waiting,
          tick.then(() =>
            assert.fail("reminder did not enter synthetic sender"),
          ),
        ]);
        assert.equal((await row())?.reminder_state, "sending");
        if (change === "edit vaccine") {
          const edited = await call("PATCH", collection + "/" + id, owner, {
            expectedVersion: 1,
            next: { date: "2026-12-17", time: "09:00" },
          });
          assert.equal(edited.status, 200);
          successor = ((await edited.json()) as { scheduleId: string })
            .scheduleId;
          assert(successor && successor !== oldSchedule);
        } else if (change === "delete vaccine") {
          assert.equal(
            (await call("DELETE", collection + "/" + id, owner)).status,
            204,
          );
        } else {
          assert.equal(
            (await call("POST", collection + "/" + id + "/stop", owner)).status,
            200,
          );
        }
        const inFlight = await row();
        assert.equal(inFlight?.reminder_state, "sending");
        assert.equal(inFlight?.reminder_retry_blocked, true);
      } finally {
        finish.open();
        await tick;
      }
      const old = await row();
      assert.equal(old?.reminder_state, "stopped");
      assert.equal(old?.reminder_attempt, 1);
      assert.equal(old?.status, treatment ? "cancelled" : "pending");
      state.now = new Date("2026-12-17T07:06:00Z");
      assert.equal(await rider.tick(), 0);
      assert.deepEqual(sent, [old?.id]);
      state.now = new Date("2026-12-17T09:01:00Z");
      assert.equal(await rider.tick(), successor ? 1 : 0);
      if (successor) {
        const planned = await admin.pool.query(
          "SELECT id,reminder_state FROM care_occurrences WHERE schedule_id=$1",
          [successor],
        );
        assert.deepEqual(planned.rows, [
          { id: sent[1], reminder_state: "sent" },
        ]);
      }
      state.now = new Date("2026-12-18T07:01:00Z");
      assert.equal(await rider.tick(), 0);
      assert.equal(sent.length, successor ? 2 : 1);
    },
  );
}
