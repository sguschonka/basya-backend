import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { requireOwnedPet } from "../pets/application/pet-scope.js";
import type { AuthService } from "../auth/auth.js";
import type { CareClock } from "../care/clock.js";
import { activeLimit } from "../care/care.js";
import type { CareScheduleBody } from "../care/contracts.js";
import * as care from "../care/infrastructure/care-repository.js";
import { extendSchedule } from "../care/materialize.js";
import { ApiError, invalidInput } from "../http/error.js";
import { zoneExists } from "../database/time-zone.js";

export interface Context {
  tx: PoolClient;
  key: [string, string];
  now: Date;
  archived: boolean;
}
export class HealthScope {
  constructor(
    private readonly auth: AuthService,
    private readonly clock: CareClock,
  ) {}
  run<T>(
    token: string,
    pet: string,
    write: boolean,
    work: (ctx: Context) => Promise<T>,
  ) {
    return this.auth.asOwner(token, async (tx, owner) => {
      const scope = await requireOwnedPet(tx, owner.id, pet, write);
      return work({
        tx,
        key: [owner.id, pet],
        now: await this.clock(tx),
        archived: scope.archived_at !== null,
      });
    });
  }
}
export async function localDay({ tx, now }: Context, zone: string) {
  if (!(await zoneExists(tx, zone))) throw invalidInput();
  return (
    await tx.query<{ day: string }>(
      "SELECT to_char($1::timestamptz AT TIME ZONE $2,'YYYY-MM-DD') AS day",
      [now, zone],
    )
  ).rows[0]!.day;
}
// Caller holds the pet lock for the entire transaction.
export async function schedule(
  { tx, key, now }: Context,
  body: CareScheduleBody,
) {
  if ((await care.countActiveSchedules(tx, ...key, now)) >= activeLimit)
    throw new ApiError(409, "CARE_ACTIVE_LIMIT");
  const row = await care.insertSchedule(tx, ...key, randomUUID(), body);
  await tx.query(
    "UPDATE care_schedules SET managed=true WHERE owner_id=$1 AND pet_id=$2 AND id=$3",
    [...key, row.id],
  );
  await extendSchedule(tx, row, now);
  return row.id;
}
export async function retire({ tx, key, now }: Context, id: string) {
  const row = await care.lockSchedule(tx, ...key, id);
  if (!row?.managed) throw new ApiError(409, "HEALTH_SCHEDULE_CONFLICT");
  await care.cancelFutureOccurrences(tx, row, now);
  await care.suppressScheduleReminders(tx, row);
  await care.cancelSchedule(tx, ...key, id, now);
}
