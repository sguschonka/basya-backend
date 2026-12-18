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

const breed = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u)
  .nullable();
const sex = z.enum(["male", "female"]).nullable();
export const petList = z.strictObject({
  status: z.enum(["active", "archived"]).optional(),
});
export const petRequests = {
  createPet: z.strictObject({
    id: petId,
    name,
    species,
    birthDate: birthDate.optional(),
    breed: breed.optional(),
    sex: sex.optional(),
  }),
  patchPet: z
    .strictObject({
      name: name.optional(),
      species: species.optional(),
      birthDate: birthDate.optional(),
      breed: breed.optional(),
      sex: sex.optional(),
    })
    .refine(
      (body) =>
        body.name !== undefined ||
        body.species !== undefined ||
        body.birthDate !== undefined ||
        body.breed !== undefined ||
        body.sex !== undefined,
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
const archivedAt = z.iso.datetime().optional();
export const petResponses = {
  overview: z.strictObject({
    pet: pet.extend({ breed, sex, archivedAt }),
    avatarVersion: z.uuid().nullable(),
    latestWeight: z
      .strictObject({
        id: z.uuid(),
        weightGrams: z.number().int().positive(),
        measuredAt: z.iso.datetime(),
      })
      .nullable(),
  }),
  pet,
  pets: z.array(pet.extend({ archivedAt })),
};
export type CreatePet = z.infer<typeof petRequests.createPet>;
export type PatchPet = z.infer<typeof petRequests.patchPet>;
