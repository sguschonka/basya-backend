import { z } from "zod";
import { petId } from "../pets/contracts.js";

export const localDate = z.iso
  .date()
  .refine((value) => value >= "2000-01-01" && value <= "2100-12-31");
const wallTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
const timeZone = z
  .string()
  .max(64)
  .regex(/^(UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/u)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  });
const title = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const kind = z.enum([
  "feeding",
  "care",
  "appointment",
  "vaccination",
  "medication",
]);
const version = z.number().int().positive().max(2147483647);
const times = z
  .array(wallTime)
  .min(1)
  .max(8)
  .refine((values) => new Set(values).size === values.length)
  .transform((values) => [...values].sort());
const weekdays = z
  .array(z.number().int().min(1).max(7))
  .min(1)
  .max(7)
  .refine((values) => new Set(values).size === values.length)
  .transform((values) => [...values].sort((a, b) => a - b));
const recurrence = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("once"), times: z.tuple([wallTime]) }),
  z.strictObject({ kind: z.literal("daily"), times }),
  z.strictObject({ kind: z.literal("weekly"), times, weekdays }),
]);
const scheduleFields = {
  title,
  kind,
  timeZone,
  startsOn: localDate,
  endsOn: localDate.nullable().optional(),
  recurrence,
  remind: z.boolean().default(false),
};
const datesMatch = (schedule: {
  startsOn: string;
  endsOn?: string | null;
  recurrence: { kind: string };
}) =>
  schedule.endsOn == null ||
  (schedule.endsOn >= schedule.startsOn &&
    (schedule.recurrence.kind !== "once" ||
      schedule.endsOn === schedule.startsOn));
const outcome = z.enum(["done", "skipped"]);
const cursor = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9_-]+$/u);
export const careQueryFields = {
  from: localDate,
  to: localDate,
  timeZone,
  after: cursor.optional(),
};
export const careRequests = {
  create: z.strictObject({ id: petId, ...scheduleFields }).refine(datesMatch),
  edit: z
    .strictObject({ expectedVersion: version, ...scheduleFields })
    .refine(datesMatch),
  cancel: z.strictObject({ expectedVersion: version }),
  outcome: z.strictObject({ status: outcome }),
  calendar: z.strictObject(careQueryFields).refine(({ from, to }) => {
    const span = (Date.parse(to) - Date.parse(from)) / 86400000;
    return span >= 0 && span <= 61;
  }),
};
const schedule = z.strictObject({
  id: petId,
  version,
  title,
  kind,
  timeZone,
  startsOn: localDate,
  endsOn: localDate.nullable(),
  recurrence,
  remind: z.boolean(),
  cancelledAt: z.iso.datetime().nullable(),
});
const occurrence = z.strictObject({
  id: petId,
  scheduleId: petId,
  scheduleVersion: version,
  title,
  kind,
  timeZone,
  localDate,
  localTime: wallTime,
  scheduledAt: z.iso.datetime(),
  status: z.enum(["pending", "done", "skipped"]),
  markedAt: z.iso.datetime().nullable(),
  overdue: z.boolean(),
});
export const careResponses = {
  schedule,
  schedules: z.array(schedule),
  occurrence,
  calendar: z.strictObject({
    items: z.array(occurrence),
    nextCursor: cursor.nullable(),
  }),
};
export type CareScheduleInput = z.output<typeof careRequests.create>;
export type CareScheduleBody = Omit<CareScheduleInput, "id">;
export type CareSchedule = z.output<typeof schedule>;
export type CareOccurrence = z.output<typeof occurrence>;
export type CareCalendar = z.output<typeof careRequests.calendar>;
export type CareOutcome = z.output<typeof outcome>;
