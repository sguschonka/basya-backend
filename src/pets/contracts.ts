import { z } from "zod";

export const petId = z.uuid();
const species = z.enum(["cat", "dog", "other"]);
const name = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const birthDate = z.iso.date().nullable();

export const petRequests = {
  createPet: z.strictObject({
    id: petId,
    name,
    species,
    birthDate: birthDate.optional(),
  }),
  patchPet: z
    .strictObject({
      name: name.optional(),
      species: species.optional(),
      birthDate: birthDate.optional(),
    })
    .refine(
      (body) =>
        body.name !== undefined ||
        body.species !== undefined ||
        body.birthDate !== undefined,
    ),
};

const pet = z.strictObject({
  id: petId,
  name,
  species,
  birthDate,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const petResponses = {
  pet,
  pets: z.array(pet),
};
export type CreatePet = z.infer<typeof petRequests.createPet>;
export type PatchPet = z.infer<typeof petRequests.patchPet>;
