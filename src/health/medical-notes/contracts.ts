import { z } from "zod";
import { localDate } from "../../care/contracts.js";
import { petId } from "../../pets/contracts.js";
import { label } from "../contracts.js";

const noteText = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .regex(/^(?:[^\p{Cc}\p{Cf}]|\n|\t)+$/u)
  .nullable();

const fields = { title: label, occurredOn: localDate, note: noteText };
const version = z.number().int().min(1).max(2147483647);

export const createMedicalNote = z.strictObject({
  id: petId,
  ...fields,
  note: noteText.optional(),
});

export const patchMedicalNote = z
  .strictObject(fields)
  .partial()
  .extend({ expectedVersion: version })
  .refine((input) => Object.keys(input).length > 1);

export const medicalNote = z.strictObject({
  id: petId,
  ...fields,
  version,
  photoVersion: z.uuid().nullable(),
});

export type NewMedicalNote = z.output<typeof createMedicalNote>;
export type MedicalNotePatch = z.output<typeof patchMedicalNote>;
export type MedicalNote = z.output<typeof medicalNote>;
