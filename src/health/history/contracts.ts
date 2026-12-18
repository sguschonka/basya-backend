import { z } from "zod";
import { localDate, careTodayQueryFields } from "../../care/contracts.js";
import { petId } from "../../pets/contracts.js";
import { label } from "../contracts.js";

const dayMs = 86_400_000;
const maxDays = 62;
export const historyParameters = {
  from: localDate,
  to: localDate,
  ...careTodayQueryFields,
  after: z
    .string()
    .min(1)
    .max(180)
    .regex(/^[A-Za-z0-9_-]+$/u)
    .optional(),
};
export const historyQuery = z
  .strictObject(historyParameters)
  .refine(
    ({ from, to }) =>
      to >= from && Date.parse(to) - Date.parse(from) < maxDays * dayMs,
  );
const family = { id: petId, date: localDate };
const title = { title: label, hasPhoto: z.boolean() };

const item = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("note"), ...family, ...title }),
  z.strictObject({ kind: z.literal("vaccination"), ...family, ...title }),
  z.strictObject({ kind: z.literal("treatment"), ...family, title: label }),
  z.strictObject({
    kind: z.literal("weight"),
    ...family,
    weightGrams: z.number().int().positive(),
    measuredAt: z.iso.datetime(),
  }),
]);
export const healthHistory = z.strictObject({
  items: z.array(item).max(50),
  nextCursor: z.string().nullable(),
});
export type HistoryQuery = z.output<typeof historyQuery>;
export type HistoryItem = z.output<typeof item>;
