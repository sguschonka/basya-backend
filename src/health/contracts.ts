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
