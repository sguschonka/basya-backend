import { zoneExists } from "../database/time-zone.js";
import { requireOwnedPet } from "../pets/application/pet-scope.js";
import type { PoolClient } from "pg";
import type { AuthService } from "../auth/auth.js";
import { ApiError, invalidInput } from "../http/error.js";
import type { CareClock } from "./clock.js";
import type {
  CareAction,
  CareCalendar,
  CareOutcome,
  CareScheduleBody,
  CareScheduleInput,
} from "./contracts.js";
import {
  calendarScope,
  decodeCursor,
  encodeCursor,
  occurrenceDto,
  pageSize,
  scheduleDto,
} from "./care-view.js";
import * as repository from "./infrastructure/care-repository.js";
import { daysVisibleAhead, extendSchedule } from "./materialize.js";
import {
  actionView,
  changeOccurrence,
  recordLegacyOutcome,
} from "./occurrence-actions.js";
import {
  listHistory,
  occurrenceExists,
} from "./infrastructure/occurrence-action-repository.js";

import { previewLimit, todayDto, todayHorizon } from "./today.js";

export const activeLimit = 32;
const notFound = () => new ApiError(404, "CARE_NOT_FOUND");
const conflict = () => new ApiError(409, "CARE_VERSION_CONFLICT");

async function requirePet(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  exclusive = false,
) {
  return requireOwnedPet(tx, ownerId, petId, exclusive, "CARE_NOT_FOUND");
}

async function checkZone(tx: PoolClient, zone: string) {
  if (!(await zoneExists(tx, zone))) throw invalidInput();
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
    (row.measurement ?? undefined) === input.measurement &&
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
      if (
        prior.managed ||
        prior.version !== input.expectedVersion ||
        prior.cancelled_at
      )
        throw conflict();
      const sameOnceTiming =
        input.recurrence.kind === "once" &&
        input.recurrence.times[0] === prior.times[0] &&
        input.timeZone === prior.time_zone &&
        input.startsOn === prior.starts_on &&
        input.kind === prior.kind;
      const changesOnceRule =
        prior.frequency === "once"
          ? !sameOnceTiming
          : input.recurrence.kind === "once";
      if (changesOnceRule && (await repository.hasPendingManualMove(tx, prior)))
        throw new ApiError(409, "CARE_ACTION_UNAVAILABLE");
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
      await repository.cancelFutureOccurrences(tx, prior, now, true);
      if (!input.remind) await repository.suppressScheduleReminders(tx, prior);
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
      if (row.managed) throw conflict();
      if (row.cancelled_at && row.version === expectedVersion + 1)
        return scheduleDto(row);
      if (row.version !== expectedVersion || row.cancelled_at) throw conflict();
      const now = await this.clock(tx);

      await repository.cancelFutureOccurrences(tx, row, now);
      await repository.suppressScheduleReminders(tx, row);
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
    const scope = calendarScope(petId, query);
    const cursor = decodeCursor(query.after, scope);
    if (cursor === undefined) throw invalidInput();
    return this.auth.asOwner(token, async (tx, owner) => {
      const pet = await requirePet(tx, owner.id, petId);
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
        items: page.map((row) => {
          const item = visibleOccurrence(row, now);
          return query.details === "actions"
            ? {
                ...item,
                action: actionView(row, now, pet.archived_at !== null),
              }
            : item;
        }),
        nextCursor:
          rows.length > pageSize
            ? encodeCursor(page[page.length - 1]!, scope)
            : null,
      };
    });
  }

  outcome(token: string, petId: string, id: string, status: CareOutcome) {
    return this.auth.asOwner(token, async (tx, owner) => {
      await requirePet(tx, owner.id, petId, true);

      const row = await repository.lockOccurrence(tx, owner.id, petId, id);
      if (!row || row.status === "cancelled") throw notFound();
      const now = await this.clock(tx);
      if (row.status === status) return visibleOccurrence(row, now);
      if (row.status !== "pending")
        throw new ApiError(409, "CARE_OUTCOME_CONFLICT");
      if (row.scheduled_at > now)
        throw new ApiError(409, "CARE_OCCURRENCE_FUTURE");

      await recordLegacyOutcome(
        tx,
        { ownerId: owner.id, petId, occurrenceId: id },
        row,
        now,
        status,
      );
      return visibleOccurrence({ ...row, status, marked_at: now }, now);
    });
  }

  today(token: string, petId: string, timeZone: string) {
    return this.auth.asOwner(token, async (tx, owner) => {
      const pet = await requirePet(tx, owner.id, petId);
      await checkZone(tx, timeZone);
      const now = await this.clock(tx);
      const rows = await repository.readTodayRows(
        tx,
        owner.id,
        petId,
        now,
        timeZone,
        todayHorizon,
        previewLimit,
        pet.archived_at !== null,
      );
      return todayDto(rows, now, timeZone);
    });
  }

  action(token: string, petId: string, id: string, input: CareAction) {
    return this.auth.asOwner(token, async (tx, owner) => {
      await requirePet(tx, owner.id, petId, true);
      if (
        input.kind === "reschedule" &&
        !(await repository.lockOccurrenceSchedule(tx, owner.id, petId, id))
      )
        throw notFound();
      const row = await repository.lockOccurrence(tx, owner.id, petId, id);
      if (!row) throw notFound();
      return changeOccurrence(
        tx,
        { ownerId: owner.id, petId, occurrenceId: id },
        row,
        input,
        await this.clock(tx),
      );
    });
  }

  actionHistory(
    token: string,
    petId: string,
    id: string,
    beforeRevision: number | null,
  ) {
    return this.auth.asOwner(token, async (tx, owner) => {
      await requirePet(tx, owner.id, petId);
      const key = { ownerId: owner.id, petId, occurrenceId: id };
      if (!(await occurrenceExists(tx, key))) throw notFound();
      const limit = 20;
      const rows = await listHistory(tx, key, beforeRevision, limit + 1);
      const items = rows.slice(0, limit).map((row) => ({
        revision: row.revision,
        kind: row.kind,
        at: row.happened_at.toISOString(),
        previousStatus: row.previous_status,
        status: row.status,
        previousScheduledAt: row.previous_scheduled_at.toISOString(),
        scheduledAt: row.scheduled_at.toISOString(),
        previousMarkedAt: row.previous_marked_at?.toISOString() ?? null,
        markedAt: row.marked_at?.toISOString() ?? null,
        previousReminderAt: row.previous_reminder_at?.toISOString() ?? null,
        reminderAt: row.reminder_at?.toISOString() ?? null,
      }));
      return {
        items,
        nextBeforeRevision:
          rows.length > limit ? items[limit - 1]!.revision : null,
      };
    });
  }
}
