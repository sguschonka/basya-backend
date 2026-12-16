import { z } from "zod";
import { petId, requests, responses } from "../contracts.js";

const json = (schema: z.ZodType) => ({
  "application/json": {
    schema: z.toJSONSchema(schema, { io: "input", target: "draft-2020-12" }),
  },
});
interface Operation {
  summary: string;
  output?: z.ZodType;
  status?: number;
  body?: z.ZodType;
  protected?: boolean;
  id?: boolean;
  errors?: readonly number[];
}
const descriptions: Record<number, string> = {
  400: "Invalid request",
  401: "Authentication or verification failed",
  404: "Not found",
  409: "Conflicting creation",
  413: "Request body too large",
  415: "Unsupported body encoding",
  429: "Too many requests",
  500: "Internal failure",
  503: "Authentication temporarily unavailable",
};

function operation(spec: Operation) {
  const status = spec.status ?? 200;
  const result: Record<string, unknown> = {
    [status]: {
      description: status === 204 ? "No content" : "Success",
      ...(spec.output ? { content: json(spec.output) } : {}),
    },
  };
  for (const code of new Set([
    ...(spec.errors ?? []),
    ...(spec.body ? [400, 413, 415] : []),
    500,
  ])) {
    result[code] = {
      description: descriptions[code],
      content: json(responses.error),
      ...([429, 503].includes(code)
        ? {
            headers: {
              "Retry-After": { schema: { type: "integer", minimum: 1 } },
            },
          }
        : {}),
    };
  }
  return {
    summary: spec.summary,
    responses: result,
    ...(spec.protected ? { security: [{ session: [] }] } : {}),
    ...(spec.body
      ? { requestBody: { required: true, content: json(spec.body) } }
      : {}),
    ...(spec.id
      ? {
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: z.toJSONSchema(petId),
            },
          ],
        }
      : {}),
  };
}
const publicAuth = [401, 429, 503] as const;

export const openapi = {
  openapi: "3.1.0",
  info: { title: "Basya API", version: "0.1.0" },
  servers: [{ url: "/api/v1" }],
  components: {
    securitySchemes: {
      session: {
        type: "http",
        scheme: "bearer",
        description: "Opaque Basya session token, not a Google ID token",
      },
    },
  },
  paths: {
    "/health": {
      get: operation({
        summary: "API process health",
        output: responses.health,
      }),
    },
    "/auth/register": {
      post: operation({
        summary:
          "Create a password account with an unverified email identifier",
        body: requests.register,
        output: responses.session,
        status: 201,
        errors: [409, 429, 503],
      }),
    },
    "/auth/login": {
      post: operation({
        summary: "Sign in with email and password",
        body: requests.login,
        output: responses.session,
        errors: publicAuth,
      }),
    },
    "/auth/google": {
      post: operation({
        summary: "Sign in with a Google ID token",
        body: requests.google,
        output: responses.session,
        errors: publicAuth,
      }),
    },
    "/auth/logout": {
      post: operation({
        summary: "Revoke the current session",
        protected: true,
        status: 204,
        errors: [401],
      }),
    },
    "/auth/delete-challenge": {
      post: operation({
        summary: "Create a one-time Google deletion nonce",
        protected: true,
        output: responses.challenge,
        status: 201,
        errors: [401, 429],
      }),
    },
    "/account": {
      get: operation({
        summary: "Read your own account",
        protected: true,
        output: responses.account,
        errors: [401],
      }),
      delete: operation({
        summary: "Reauthenticate and permanently delete your account and pets",
        protected: true,
        body: requests.deleteAccount,
        status: 204,
        errors: publicAuth,
      }),
    },
    "/pets": {
      get: operation({
        summary: "List your pets",
        protected: true,
        output: responses.pets,
        errors: [401],
      }),
      post: operation({
        summary: "Create a pet under your account with a client-generated id",
        protected: true,
        body: requests.createPet,
        output: responses.pet,
        status: 201,
        errors: [401, 409],
      }),
    },
    "/pets/{id}": {
      get: operation({
        summary: "Read your own pet",
        protected: true,
        id: true,
        output: responses.pet,
        errors: [400, 401, 404],
      }),
      patch: operation({
        summary: "Update your own pet",
        protected: true,
        id: true,
        body: requests.patchPet,
        output: responses.pet,
        errors: [401, 404],
      }),
      delete: operation({
        summary: "Delete your own pet",
        protected: true,
        id: true,
        status: 204,
        errors: [400, 401, 404],
      }),
    },
  },
};
