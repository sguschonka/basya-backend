import { z } from "zod";

// The stored account key is case-insensitive, without cross-provider dot/plus alias guesses.
export const emailAddress = z
  .string()
  .trim()
  .max(254)
  .regex(/^[\x21-\x7e]+$/u)
  .regex(
    /^[A-Z0-9_+%'-]+(?:\.[A-Z0-9_+%'-]+)*@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$/iu,
  )
  .refine((email) => email.indexOf("@") <= 64)
  .transform((email) => email.toLowerCase());
const password = z.string().min(1).max(128);
const newPassword = z.string().min(12).max(128);
const idToken = z.string().min(12).max(6144);
export const petId = z.uuid();
const nonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const species = z.enum(["cat", "dog", "other"]);
const name = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const birthDate = z.iso.date().nullable();

export const requests = {
  register: z.strictObject({ email: emailAddress, password: newPassword }),
  login: z.strictObject({ email: emailAddress, password }),
  google: z.strictObject({ idToken }),
  deleteAccount: z.discriminatedUnion("method", [
    z.strictObject({ method: z.literal("password"), password }),
    z.strictObject({ method: z.literal("google"), idToken }),
  ]),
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

const account = z.strictObject({
  id: z.uuid(),
  email: z.email(),
  method: z.enum(["password", "google"]),
});
const pet = z.strictObject({
  id: petId,
  name,
  species,
  birthDate,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const responses = {
  account,
  session: z.strictObject({
    token: nonce,
    expiresAt: z.iso.datetime(),
    account,
  }),
  challenge: z.strictObject({ nonce, expiresAt: z.iso.datetime() }),
  pet,
  pets: z.array(pet),
  error: z.strictObject({ code: z.string() }),
  health: z.strictObject({ status: z.literal("ok") }),
};
export type Account = z.infer<typeof account>;
export type CreatePet = z.infer<typeof requests.createPet>;
export type PatchPet = z.infer<typeof requests.patchPet>;
export type DeleteAccount = z.infer<typeof requests.deleteAccount>;
