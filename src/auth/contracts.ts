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
const nonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);

export const authRequests = {
  register: z.strictObject({ email: emailAddress, password: newPassword }),
  login: z.strictObject({ email: emailAddress, password }),
  google: z.strictObject({ idToken }),
  deleteAccount: z.discriminatedUnion("method", [
    z.strictObject({ method: z.literal("password"), password }),
    z.strictObject({ method: z.literal("google"), idToken }),
  ]),
};

const account = z.strictObject({
  id: z.uuid(),
  email: z.email(),
  method: z.enum(["password", "google"]),
});
export const authResponses = {
  account,
  session: z.strictObject({
    token: nonce,
    expiresAt: z.iso.datetime(),
    account,
  }),
  challenge: z.strictObject({ nonce, expiresAt: z.iso.datetime() }),
};
export type Account = z.infer<typeof account>;
export type DeleteAccount = z.infer<typeof authRequests.deleteAccount>;
