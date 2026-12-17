import { z } from "zod";
import { careTodayQueryFields } from "../care/contracts.js";
const measuredAt = z.iso
  .datetime({ offset: true })
  .refine(
    (value) =>
      Number.isFinite(Date.parse(value)) &&
      !/\.\d{4}/u.test(value) &&
      new Date(value).getUTCFullYear() > 0 &&
      new Date(value).getUTCFullYear() < 10000,
  );
const fields = {
  weightGrams: z.number().int().positive().max(2147483647),
  measuredAt,
  comment: z
    .string()
    .trim()
    .max(1000)
    .refine((v) => !v.includes("\0"))
    .nullable(),
};
export const createWeight = z.strictObject({
  id: z.uuid(),
  ...fields,
  comment: fields.comment.optional(),
});
export const patchWeight = z
  .strictObject(fields)
  .partial()
  .refine((v) => Object.keys(v).length > 0);
export const weight = z.strictObject({
  id: z.uuid(),
  ...fields,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const summaryQuery = z.strictObject({
  ...careTodayQueryFields,
  period: z.enum(["week", "month", "quarter", "year"]),
});
export const historyQuery = z.strictObject({
  after: z
    .string()
    .max(160)
    .regex(/^[A-Za-z0-9_-]+$/u)
    .optional(),
});
export const weightHistory = z.strictObject({
  items: z.array(weight),
  nextCursor: z.string().nullable(),
});
export const weightSummary = z.strictObject({
  ...summaryQuery.shape,
  from: z.iso.date(),
  to: z.iso.date(),
  latest: weight.nullable(),
  points: z.array(
    weight.pick({ id: true, measuredAt: true, weightGrams: true }),
  ),
  changeGrams: z.number().int().nullable(),
});
export type WeightInput = z.output<typeof createWeight>;
export type WeightPatch = z.output<typeof patchWeight>;
export type PeriodQuery = z.output<typeof summaryQuery>;
