import { z } from "zod";

const endpoint = z.string().regex(/^https:\/\/[\x21-\x7e]{1,2038}$/u);
export const pushReference = z.strictObject({
  id: z.uuid(),
  version: z.number().int().min(1).max(2_147_483_647),
});
export const pushRequests = {
  status: z.strictObject({ endpoint: endpoint.nullable() }),
  subscribe: z.strictObject({
    endpoint,
    expiresAt: z.number().int().nonnegative().max(253402300799999).nullable(),
    keys: z.strictObject({
      p256dh: z.string().regex(/^B[A-Za-z0-9_-]{86}$/u),
      auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/u),
    }),
    replace: pushReference.optional(),
  }),
  remove: pushReference,
  logout: z.strictObject({ push: pushReference.optional() }),
} as const;

export type PushReference = z.infer<typeof pushReference>;
export type PushSubscriptionInput = z.infer<typeof pushRequests.subscribe>;
export type PushStatus =
  | { state: "inactive"; subscription: null }
  | { state: "active" | "other-device"; subscription: PushReference };
