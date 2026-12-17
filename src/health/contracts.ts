import { z } from "zod";
import { localDate, careTodayQueryFields } from "../care/contracts.js";
export const label = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
export const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
const next = z.strictObject({ date: localDate, time }).nullable();
const fields = {
  name: label,
  givenOn: localDate.nullable(),
  next,
  ...careTodayQueryFields,
};
export const vaccineCreate = z
  .strictObject({ id: z.uuid(), ...fields })
  .refine((v) => v.givenOn !== null || v.next !== null);
export const vaccineEdit = z
  .strictObject(fields)
  .partial()
  .extend({ expectedVersion: z.number().int().positive() })
  .refine((v) => Object.keys(v).length > 1);
export const vaccine = z.strictObject({
  id: z.uuid(),
  ...fields,
  version: z.number().int(),
  scheduleId: z.uuid().nullable(),
  photoVersion: z.uuid().nullable(),
});

const medication = z.strictObject({
  name: label,
  dosage: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  times: z
    .array(time)
    .min(1)
    .max(8)
    .refine((a) => new Set(a).size === a.length),
});
const course = {
  id: z.uuid(),
  name: label,
  startsOn: localDate,
  endsOn: localDate.nullable(),
  ...careTodayQueryFields,
};
export const treatmentCreate = z
  .strictObject({ ...course, medications: z.array(medication).min(1).max(8) })
  .refine((c) => !c.endsOn || c.endsOn >= c.startsOn);
export const treatment = z.strictObject({
  ...course,
  medications: z.array(medication.extend({ scheduleId: z.uuid() })),
  status: z.enum(["planned", "active", "completed", "stopped"]),
  currentDay: z.number().int().nonnegative(),
  totalDays: z.number().int().positive().nullable(),
  stoppedAt: z.iso.datetime().nullable(),
  nextIntakeAt: z.iso.datetime().nullable(),
  overdueCount: z.number().int().nonnegative(),
});

export const summaryQuery = z.strictObject(careTodayQueryFields);
const weightPoint = z.strictObject({
  id: z.uuid(),
  weightGrams: z.number().int().positive(),
  measuredAt: z.iso.datetime(),
});
export const summary = z.strictObject({
  nextVaccination: z
    .strictObject({ id: z.uuid(), name: label, date: localDate })
    .nullable(),
  activeTreatments: z.array(
    treatment.pick({
      id: true,
      name: true,
      currentDay: true,
      totalDays: true,
      nextIntakeAt: true,
      overdueCount: true,
    }),
  ),
  weight: z.strictObject({
    latest: weightPoint.nullable(),
    points: z.array(weightPoint).max(7),
  }),
});
