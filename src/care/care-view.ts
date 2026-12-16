import { z } from "zod";
import { petId as uuid } from "../pets/contracts.js";
import type { CareOccurrence, CareSchedule } from "./contracts.js";
import type {
  OccurrenceRow,
  ScheduleRow,
} from "./infrastructure/care-repository.js";

export const pageSize = 200;
const cursorSchema = z.tuple([z.iso.datetime(), uuid]);
export const encodeCursor = (row: OccurrenceRow) =>
  Buffer.from(
    JSON.stringify([row.scheduled_at.toISOString(), row.id]),
  ).toString("base64url");
export function decodeCursor(value: string | undefined) {
  if (!value) return null;
  try {
    return cursorSchema.parse(
      JSON.parse(Buffer.from(value, "base64url").toString("utf8")),
    );
  } catch {
    return undefined;
  }
}
export const scheduleDto = (row: ScheduleRow): CareSchedule => ({
  id: row.id,
  version: row.version,
  title: row.title,
  kind: row.kind,
  timeZone: row.time_zone,
  startsOn: row.starts_on,
  endsOn: row.ends_on,
  remind: row.remind,
  recurrence:
    row.frequency === "once"
      ? { kind: "once", times: [row.times[0]!] }
      : row.frequency === "weekly"
        ? { kind: "weekly", times: row.times, weekdays: row.weekdays }
        : { kind: "daily", times: row.times },
  cancelledAt: row.cancelled_at?.toISOString() ?? null,
});
export function occurrenceDto(
  row: OccurrenceRow,
  now: Date,
): CareOccurrence | undefined {
  if (row.status === "cancelled") return undefined;
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    scheduleVersion: row.schedule_version,
    title: row.title,
    kind: row.kind,
    timeZone: row.time_zone,
    localDate: row.local_on,
    localTime: row.local_time,
    scheduledAt: row.scheduled_at.toISOString(),
    status: row.status,
    markedAt: row.marked_at?.toISOString() ?? null,
    overdue: row.status === "pending" && row.scheduled_at < now,
  };
}
