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
  measurement: z.literal("weight").optional(),
  timeZone,
  startsOn: localDate,
  endsOn: localDate.nullable().optional(),
  recurrence,
  remind: z.boolean().default(false),
};
const datesMatch = (schedule: {
  kind: string;
  measurement?: string;
  startsOn: string;
  endsOn?: string | null;
  recurrence: { kind: string };
}) =>
  (!schedule.measurement || schedule.kind === "care") &&
  (schedule.endsOn == null ||
    (schedule.endsOn >= schedule.startsOn &&
      (schedule.recurrence.kind !== "once" ||
        schedule.endsOn === schedule.startsOn)));
const outcome = z.enum(["done", "skipped"]);
const occurrenceStatus = z.enum(["pending", "done", "skipped"]);
const revision = z.number().int().min(0).max(2147483647);
const actionKind = z.enum([
  "reschedule",
  "snooze",
  "undo-outcome",
  "record-outcome",
]);
const actionBase = { commandId: petId, expectedRevision: revision };
const action = z.discriminatedUnion("kind", [
  z.strictObject({
    ...actionBase,
    kind: z.literal("reschedule"),
    localDate,
    localTime: wallTime,
  }),
  z.strictObject({
    ...actionBase,
    kind: z.literal("snooze"),
    minutes: z.union([z.literal(5), z.literal(10), z.literal(15)]),
  }),
  z.strictObject({ ...actionBase, kind: z.literal("undo-outcome") }),
  z.strictObject({
    ...actionBase,
    kind: z.literal("record-outcome"),
    status: outcome,
  }),
]);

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
  details: z.literal("actions").optional(),
  kind: kind.optional(),
  status: occurrenceStatus.optional(),
};
export const careTodayQueryFields = { timeZone };
export const careActionHistoryQueryFields = {
  beforeRevision: z
    .string()
    .regex(/^[1-9]\d{0,9}$/u)
    .transform(Number)
    .pipe(version)
    .optional(),
};
export const careRequests = {
  today: z.strictObject(careTodayQueryFields),
  create: z.strictObject({ id: petId, ...scheduleFields }).refine(datesMatch),
  edit: z
    .strictObject({ expectedVersion: version, ...scheduleFields })
    .refine(datesMatch),
  cancel: z.strictObject({ expectedVersion: version }),
  outcome: z.strictObject({ status: outcome }),
  action,
  actionHistory: z.strictObject(careActionHistoryQueryFields),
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
  measurement: z.literal("weight").optional(),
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
  measurement: z.literal("weight").optional(),
  timeZone,
  localDate,
  localTime: wallTime,
  scheduledAt: z.iso.datetime(),
  status: occurrenceStatus,
  markedAt: z.iso.datetime().nullable(),
  overdue: z.boolean(),
});
const occurrenceWithAction = occurrence.extend({
  action: z.strictObject({
    revision,
    canReschedule: z.boolean(),
    canSnooze: z.boolean(),
    canUndo: z.boolean(),
  }),
});
const todaySection = z.strictObject({
  items: z.array(occurrenceWithAction),
  hasMore: z.boolean(),
});
const careToday = z.strictObject({
  localDate,
  timeZone,
  from: localDate,
  to: localDate,
  progress: z.strictObject({
    total: z.number().int().nonnegative(),
    done: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
  }),
  overdue: todaySection,
  today: todaySection,
  upcoming: todaySection,
});
const actionHistoryItem = z.strictObject({
  revision: version,
  kind: actionKind,
  at: z.iso.datetime(),
  previousStatus: occurrenceStatus,
  status: occurrenceStatus,
  previousScheduledAt: z.iso.datetime(),
  scheduledAt: z.iso.datetime(),
  previousMarkedAt: z.iso.datetime().nullable(),
  markedAt: z.iso.datetime().nullable(),
  previousReminderAt: z.iso.datetime().nullable(),
  reminderAt: z.iso.datetime().nullable(),
});
const calendar = z.strictObject({
  items: z.array(occurrence),
  nextCursor: cursor.nullable(),
});
const calendarWithActions = calendar.extend({
  items: z.array(occurrenceWithAction),
});
export const careResponses = {
  schedule,
  schedules: z.array(schedule),
  occurrence,
  calendar,
  calendarWithActions,
  occurrenceWithAction,
  today: careToday,
  actionAck: z.strictObject({ commandId: petId, revision: version }),
  actionHistory: z.strictObject({
    items: z.array(actionHistoryItem),
    nextBeforeRevision: version.nullable(),
  }),
};
export type CareScheduleInput = z.output<typeof careRequests.create>;
export type CareScheduleBody = Omit<CareScheduleInput, "id">;
export type CareSchedule = z.output<typeof schedule>;
export type CareOccurrence = z.output<typeof occurrence>;
export type CareCalendar = z.output<typeof careRequests.calendar>;
export type CareOutcome = z.output<typeof outcome>;

export type CareAction = z.output<typeof action>;
export type CareOccurrenceWithAction = z.output<typeof occurrenceWithAction>;

export type CareToday = z.output<typeof careToday>;
