import { createHash } from "node:crypto";
import { z } from "zod";
import { petId as uuid } from "../pets/contracts.js";
import type {
  CareCalendar,
  CareOccurrence,
  CareSchedule,
} from "./contracts.js";
import type {
  OccurrenceRow,
  ScheduleRow,
} from "./infrastructure/care-repository.js";

export const pageSize = 200;
const timestamp = z.iso.datetime();
const cursorSchema = z.union([
  z.tuple([timestamp, uuid]),
  z.tuple([timestamp, uuid, z.string().regex(/^[A-Za-z0-9_-]{16}$/u)]),
]);
export function calendarScope(petId: string, query: CareCalendar) {
  if (query.kind === undefined && query.status === undefined) return undefined;
  return createHash("sha256")
    .update(
      JSON.stringify([
        petId,
        query.from,
        query.to,
        query.timeZone,
        query.kind,
        query.status,
      ]),
    )
    .digest()
    .subarray(0, 12)
    .toString("base64url");
}
export const encodeCursor = (row: OccurrenceRow, scope?: string) =>
  Buffer.from(
    JSON.stringify(
      scope === undefined
        ? [row.scheduled_at.toISOString(), row.id]
        : [row.scheduled_at.toISOString(), row.id, scope],
    ),
  ).toString("base64url");
export function decodeCursor(value: string | undefined, scope?: string) {
  if (!value) return null;
  try {
    const [date, id, cursorScope] = cursorSchema.parse(
      JSON.parse(Buffer.from(value, "base64url").toString("utf8")),
    );
    if (cursorScope !== scope) return undefined;
    return [date, id] as const;
  } catch {
    return undefined;
  }
}
export const scheduleDto = (row: ScheduleRow): CareSchedule => ({
  id: row.id,
  version: row.version,
  title: row.title,
  kind: row.kind,
  ...(row.measurement ? { measurement: row.measurement } : {}),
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
    ...(row.measurement ? { measurement: row.measurement } : {}),
    timeZone: row.time_zone,
    localDate: row.local_on,
    localTime: row.local_time,
    scheduledAt: row.scheduled_at.toISOString(),
    status: row.status,
    markedAt: row.marked_at?.toISOString() ?? null,
    overdue: row.status === "pending" && row.scheduled_at < now,
  };
}
