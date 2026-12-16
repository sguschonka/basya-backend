import type { PoolClient } from "pg";
import type { AuthService } from "../auth/auth.js";
import { ApiError, invalidInput } from "../http/error.js";
import type { CareClock } from "./clock.js";
import type {
  CareCalendar,
  CareOutcome,
  CareScheduleBody,
  CareScheduleInput,
} from "./contracts.js";
import {
  decodeCursor,
  encodeCursor,
  occurrenceDto,
  pageSize,
  scheduleDto,
} from "./care-view.js";
import * as repository from "./infrastructure/care-repository.js";
import { daysVisibleAhead, extendSchedule } from "./materialize.js";

const activeLimit = 32;
const notFound = () => new ApiError(404, "CARE_NOT_FOUND");
const conflict = () => new ApiError(409, "CARE_VERSION_CONFLICT");

async function requirePet(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  exclusive = false,
) {
  if (!(await repository.lockPet(tx, ownerId, petId, exclusive)))
    throw notFound();
}

async function checkZone(tx: PoolClient, zone: string) {
  if (!(await repository.zoneExists(tx, zone))) throw invalidInput();
}

function visibleOccurrence(row: repository.OccurrenceRow, now: Date) {
  const result = occurrenceDto(row, now);
  if (!result) throw notFound();
  return result;
}

function isSame(row: repository.ScheduleRow, input: CareScheduleInput) {
  return (
    !row.cancelled_at &&
    row.title === input.title &&
    row.kind === input.kind &&
    row.time_zone === input.timeZone &&
    row.starts_on === input.startsOn &&
    row.ends_on === (input.endsOn ?? null) &&
    row.frequency === input.recurrence.kind &&
    row.remind === input.remind &&
    JSON.stringify(row.times) === JSON.stringify(input.recurrence.times) &&
    (input.recurrence.kind !== "weekly" ||
      JSON.stringify(row.weekdays) ===
        JSON.stringify(input.recurrence.weekdays))
  );
}

export class CareService {
  constructor(
    private readonly auth: AuthService,
    private readonly clock: CareClock,
  ) {}

  schedules(token: string, petId: string) {
    return this.auth.asOwner(token, async (tx, owner) => {
      await requirePet(tx, owner.id, petId);
      const now = await this.clock(tx);

      const rows = await repository.listActiveSchedules(
        tx,
        owner.id,
        petId,
        now,
        activeLimit,
      );
      return rows.map(scheduleDto);
    });
  }

  create(token: string, petId: string, input: CareScheduleInput) {
    return this.auth.asOwner(token, async (tx, owner) => {
      await requirePet(tx, owner.id, petId, true);
      const prior = await repository.lockSchedule(
        tx,
        owner.id,
        petId,
        input.id,
      );
      if (prior) {
        if (!isSame(prior, input)) throw conflict();
        return scheduleDto(prior);
      }
      await checkZone(tx, input.timeZone);
      const now = await this.clock(tx);

      const count = await repository.countActiveSchedules(
        tx,
        owner.id,
        petId,
        now,
      );
      if (count >= activeLimit) throw new ApiError(409, "CARE_ACTIVE_LIMIT");
      const row = await repository.insertSchedule(
        tx,
        owner.id,
        petId,
        input.id,
        input,
      );
      await extendSchedule(tx, row, now);
      return scheduleDto(row);
    });
  }

  edit(
    token: string,
    petId: string,
    id: string,
    input: CareScheduleBody & { expectedVersion: number },
  ) {
    return this.auth.asOwner(token, async (tx, owner) => {
      await requirePet(tx, owner.id, petId, true);
      const prior = await repository.lockSchedule(tx, owner.id, petId, id);
      if (!prior) throw notFound();
      if (prior.version !== input.expectedVersion || prior.cancelled_at)
        throw conflict();
      await checkZone(tx, input.timeZone);
      const now = await this.clock(tx);
      // Check the same live quota when bringing a finished schedule back into use.

      const count = await repository.countActiveSchedules(
        tx,
        owner.id,
        petId,
        now,
        id,
      );
      if (count >= activeLimit) throw new ApiError(409, "CARE_ACTIVE_LIMIT");
      await repository.cancelFutureOccurrences(tx, prior, now);
      const row = await repository.updateSchedule(
        tx,
        owner.id,
        petId,
        id,
        input,
      );
      await extendSchedule(tx, row, now);
      return scheduleDto(row);
    });
  }

  cancel(token: string, petId: string, id: string, expectedVersion: number) {
    return this.auth.asOwner(token, async (tx, owner) => {
      await requirePet(tx, owner.id, petId, true);
      const row = await repository.lockSchedule(tx, owner.id, petId, id);
      if (!row) throw notFound();
      if (row.cancelled_at && row.version === expectedVersion + 1)
        return scheduleDto(row);
      if (row.version !== expectedVersion || row.cancelled_at) throw conflict();
      const now = await this.clock(tx);

      await repository.cancelFutureOccurrences(tx, row, now);
      const changed = await repository.cancelSchedule(
        tx,
        owner.id,
        petId,
        id,
        now,
      );
      return scheduleDto(changed);
    });
  }

  calendar(token: string, petId: string, query: CareCalendar) {
    const cursor = decodeCursor(query.after);
    if (cursor === undefined) throw invalidInput();
    return this.auth.asOwner(token, async (tx, owner) => {
      await requirePet(tx, owner.id, petId);
      await checkZone(tx, query.timeZone);
      const now = await this.clock(tx);

      if (
        !(await repository.canReadCalendarThrough(
          tx,
          query.to,
          now,
          query.timeZone,
          daysVisibleAhead,
        ))
      )
        throw invalidInput();
      const rows = await repository.listCalendarRows(
        tx,
        owner.id,
        petId,
        query,
        cursor,
        pageSize + 1,
      );
      const page = rows.slice(0, pageSize);
      return {
        items: page.map((row) => visibleOccurrence(row, now)),
        nextCursor:
          rows.length > pageSize ? encodeCursor(page[page.length - 1]!) : null,
      };
    });
  }

  outcome(token: string, petId: string, id: string, status: CareOutcome) {
    return this.auth.asOwner(token, async (tx, owner) => {
      await requirePet(tx, owner.id, petId);

      const row = await repository.lockOccurrence(tx, owner.id, petId, id);
      if (!row || row.status === "cancelled") throw notFound();
      const now = await this.clock(tx);
      if (row.status === status) return visibleOccurrence(row, now);
      if (row.status !== "pending")
        throw new ApiError(409, "CARE_OUTCOME_CONFLICT");
      if (row.scheduled_at > now)
        throw new ApiError(409, "CARE_OCCURRENCE_FUTURE");

      const changed = await repository.writeOutcome(
        tx,
        owner.id,
        petId,
        id,
        status,
        now,
      );
      return visibleOccurrence(changed, now);
    });
  }
}
