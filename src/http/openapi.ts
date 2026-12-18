import * as health from "../health/contracts.js";
import {
  healthHistory,
  historyParameters,
} from "../health/history/contracts.js";
import * as notes from "../health/medical-notes/contracts.js";
import { avatarQuery } from "../attachments/controller.js";
import { z } from "zod";
import { authRequests, authResponses } from "../auth/contracts.js";
import {
  petId,
  petList,
  petRequests,
  petResponses,
} from "../pets/contracts.js";
import {
  careActionHistoryQueryFields,
  careQueryFields,
  careTodayQueryFields,
  careRequests,
  careResponses,
} from "../care/contracts.js";

import { careTemplateList } from "../care/templates/catalog.js";
import { pushReference, pushRequests } from "../push/contracts.js";

import * as weights from "../measurements/contracts.js";
const petRoute = {
  protected: true,
  pathIds: ["petId"],
  errors: [400, 401, 404],
};
const errorResponse = z.strictObject({ code: z.string() });
const healthResponse = z.strictObject({ status: z.literal("ok") });

const json = (schema: z.ZodType) => ({
  "application/json": {
    schema: z.toJSONSchema(schema, { io: "input", target: "draft-2020-12" }),
  },
});
type OperationQuery = Record<string, z.ZodType>;
interface Operation {
  summary: string;
  output?: z.ZodType;
  status?: number;
  body?: z.ZodType;
  bodyOptional?: boolean;
  protected?: boolean;
  id?: boolean;
  pathIds?: string[];
  query?: NonNullable<OperationQuery>;
  errors?: readonly number[];
}
const descriptions: Record<number, string> = {
  400: "Invalid request",
  401: "Authentication or verification failed",
  404: "Not found",
  409: "Conflicting change or archived resource",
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
      description:
        status === 302
          ? "Signed avatar redirect"
          : status === 204
            ? "No content"
            : "Success",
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
      content: json(errorResponse),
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
      ? {
          requestBody: {
            required: spec.bodyOptional !== true,
            content: json(spec.body),
          },
        }
      : {}),
    ...(spec.id || spec.pathIds || spec.query
      ? {
          parameters: [
            ...(spec.id ? ["id"] : (spec.pathIds ?? [])).map((name) => ({
              name,
              in: "path",
              required: true,
              schema: z.toJSONSchema(petId),
            })),
            ...Object.entries(spec.query ?? {}).map(([name, schema]) => ({
              name,
              in: "query",
              required: !schema.isOptional(),
              schema: z.toJSONSchema(schema, { io: "input" }),
            })),
          ],
        }
      : {}),
  };
}
const publicAuth = [401, 429, 503] as const;

const photoRoutes = (
  pathIds: string[],
  linkSummary = "Redirect to a private 60-second avatar link",
) => ({
  get: {
    ...operation({
      ...petRoute,
      pathIds,
      summary: linkSummary,
      query: avatarQuery.shape,
      status: 302,
      errors: [400, 401, 404, 503],
    }),
  },
  put: {
    ...operation({
      ...petRoute,
      pathIds,
      summary: "Replace pet photo (5 MiB, 24 MP maximum)",
      output: z.strictObject({ avatarVersion: z.uuid() }),
      errors: [400, 401, 404, 409, 413, 415, 503],
    }),
    requestBody: {
      required: true,
      content: Object.fromEntries(
        ["image/jpeg", "image/png", "image/webp"].map((type) => [
          type,
          { schema: { type: "string", format: "binary" } },
        ]),
      ),
    },
  },
  delete: operation({
    ...petRoute,
    pathIds,
    summary: "Remove pet photo",
    errors: [...petRoute.errors, 409],
    status: 204,
  }),
});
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
    "/pets/{petId}/health/history": {
      get: operation({
        ...petRoute,
        summary:
          "Read up to 50 chronological health summaries within 62 inclusive local days",
        query: historyParameters,
        output: healthHistory,
      }),
    },
    "/pets/{petId}/medical-notes": {
      post: operation({
        ...petRoute,
        summary: "Record a dated owner note without scheduling a reminder",
        body: notes.createMedicalNote,
        output: notes.medicalNote,
        status: 201,
        errors: [...petRoute.errors, 409],
      }),
    },
    "/pets/{petId}/medical-notes/{id}": {
      get: operation({
        ...petRoute,
        pathIds: ["petId", "id"],
        summary: "Read your own medical note",
        output: notes.medicalNote,
      }),
      patch: operation({
        ...petRoute,
        pathIds: ["petId", "id"],
        summary: "Edit your own medical note at the expected version",
        body: notes.patchMedicalNote,
        output: notes.medicalNote,
        errors: [...petRoute.errors, 409],
      }),
      delete: operation({
        ...petRoute,
        pathIds: ["petId", "id"],
        summary: "Delete a medical note and retire its attached photo",
        status: 204,
        errors: [...petRoute.errors, 409],
      }),
    },
    "/pets/{petId}/medical-notes/{id}/photo": photoRoutes(
      ["petId", "id"],
      "Redirect to a private 60-second medical-note photo",
    ),
    "/pets/{petId}/health/summary": {
      get: operation({
        ...petRoute,
        summary: "Next vaccination, active courses and monthly weight chart",
        query: health.summaryQuery.shape,
        output: health.summary,
      }),
    },
    "/pets/{petId}/treatments": {
      get: operation({
        ...petRoute,
        summary: "List treatments",
        output: health.treatment.array(),
      }),
      post: operation({
        ...petRoute,
        summary: "Create treatment and dosing schedules",
        status: 201,
        body: health.treatmentCreate,
        output: health.treatment,
        errors: [400, 401, 404, 409],
      }),
    },
    "/pets/{petId}/treatments/{id}": {
      get: operation({
        ...petRoute,
        pathIds: ["petId", "id"],
        summary: "Treatment and next intake",
        output: health.treatment,
      }),
    },
    "/pets/{petId}/treatments/{id}/stop": {
      post: operation({
        ...petRoute,
        pathIds: ["petId", "id"],
        summary: "Stop treatment",
        errors: [...petRoute.errors, 409],
        output: health.treatment,
      }),
    },
    "/pets/{petId}/avatar": photoRoutes(["petId"]),
    "/pets/{petId}/vaccinations/{id}/photo": photoRoutes(["petId", "id"]),
    "/pets/{petId}/vaccinations": {
      get: operation({
        ...petRoute,
        summary: "Vaccination records",
        output: health.vaccine.array(),
      }),
      post: operation({
        ...petRoute,
        summary: "Record vaccination or planned reminder",
        body: health.vaccineCreate,
        status: 201,
        output: health.vaccine,
        errors: [400, 401, 404, 409],
      }),
    },
    "/pets/{petId}/vaccinations/{id}": {
      patch: operation({
        ...petRoute,
        pathIds: ["petId", "id"],
        summary: "Edit or reschedule vaccination",
        body: health.vaccineEdit,
        output: health.vaccine,
        errors: [400, 401, 404, 409],
      }),
      delete: operation({
        ...petRoute,
        pathIds: ["petId", "id"],
        summary: "Remove vaccination and future reminder",
        errors: [...petRoute.errors, 409],
        status: 204,
      }),
    },
    "/pets/{petId}/weights": {
      get: operation({
        ...petRoute,
        summary: "Weight history, newest first",
        query: weights.historyQuery.shape,
        output: weights.weightHistory,
      }),
      post: operation({
        ...petRoute,
        summary: "Record grams at an instant",
        status: 201,
        errors: [...petRoute.errors, 409],
        body: weights.createWeight,
        output: weights.weight,
      }),
    },
    "/pets/{petId}/weights/{id}": {
      patch: operation({
        ...petRoute,
        pathIds: ["petId", "id"],
        summary: "Edit a weight",
        errors: [...petRoute.errors, 409],
        body: weights.patchWeight,
        output: weights.weight,
      }),
      delete: operation({
        ...petRoute,
        pathIds: ["petId", "id"],
        summary: "Delete a weight",
        errors: [...petRoute.errors, 409],
        status: 204,
      }),
    },
    "/pets/{petId}/weights/summary": {
      get: operation({
        ...petRoute,
        summary: "Latest weight and ascending chart",
        query: weights.summaryQuery.shape,
        output: weights.weightSummary,
      }),
    },
    "/health": {
      get: operation({
        summary: "API process health",
        output: healthResponse,
      }),
    },
    "/auth/register": {
      post: operation({
        summary:
          "Create a password account with an unverified email identifier",
        body: authRequests.register,
        output: authResponses.session,
        status: 201,
        errors: [409, 429, 503],
      }),
    },
    "/auth/login": {
      post: operation({
        summary: "Sign in with email and password",
        body: authRequests.login,
        output: authResponses.session,
        errors: publicAuth,
      }),
    },
    "/auth/google": {
      post: operation({
        summary: "Sign in with a Google ID token",
        body: authRequests.google,
        output: authResponses.session,
        errors: publicAuth,
      }),
    },
    "/auth/logout": {
      post: operation({
        summary: "Revoke the current session and its bound browser, if any",
        body: pushRequests.logout,
        bodyOptional: true,
        protected: true,
        status: 204,
        errors: [401],
      }),
    },
    "/auth/delete-challenge": {
      post: operation({
        summary: "Create a one-time Google deletion nonce",
        protected: true,
        output: authResponses.challenge,
        status: 201,
        errors: [401, 429],
      }),
    },
    "/account": {
      get: operation({
        summary: "Read your own account",
        protected: true,
        output: authResponses.account,
        errors: [401],
      }),
      delete: operation({
        summary: "Reauthenticate and permanently delete your account and pets",
        protected: true,
        body: authRequests.deleteAccount,
        status: 204,
        errors: publicAuth,
      }),
    },
    "/account/push/config": {
      get: operation({
        summary: "Check if optional Web Push is available",
        protected: true,
        output: z.strictObject({
          enabled: z.boolean(),
          publicKey: z.string().nullable(),
        }),
        errors: [401],
      }),
    },
    "/account/push/status": {
      post: operation({
        summary:
          "Read whether this browser or another installation owns your enabled slot",
        protected: true,
        body: pushRequests.status,
        output: z.strictObject({
          state: z.enum(["inactive", "active", "other-device"]),
          subscription: pushReference.nullable(),
        }),
        errors: [401],
      }),
    },
    "/account/push/subscription": {
      put: operation({
        summary:
          "Enable this browser, replacing another only with the exact confirmed version",
        protected: true,
        body: pushRequests.subscribe,
        output: pushReference,
        errors: [401, 409, 503],
      }),
      delete: operation({
        summary: "Revoke only the specified current version of your own device",
        protected: true,
        body: pushRequests.remove,
        status: 204,
        errors: [401],
      }),
    },
    "/pets": {
      get: operation({
        summary: "List active (default) or archived pets you own",
        protected: true,
        query: petList.shape,
        output: petResponses.pets,
        errors: [400, 401],
      }),
      post: operation({
        summary: "Create a pet under your account with a client-generated id",
        protected: true,
        body: petRequests.createPet,
        output: petResponses.pet,
        status: 201,
        errors: [401, 409],
      }),
    },
    "/care/templates": {
      get: operation({
        summary: "List editable care templates without scheduling a task",
        protected: true,
        output: careTemplateList,
        errors: [401],
      }),
    },
    "/pets/{petId}/care/schedules": {
      get: operation({
        summary: "List active care schedules",
        protected: true,
        pathIds: ["petId"],
        output: careResponses.schedules,
        errors: [400, 401, 404],
      }),
      post: operation({
        summary:
          "Create a one-time, daily or weekly schedule with explicit local times",
        protected: true,
        pathIds: ["petId"],
        body: careRequests.create,
        output: careResponses.schedule,
        status: 201,
        errors: [401, 404, 409],
      }),
    },
    "/pets/{petId}/care/schedules/{scheduleId}": {
      put: operation({
        summary: "Replace future pending events without changing history",
        protected: true,
        pathIds: ["petId", "scheduleId"],
        body: careRequests.edit,
        output: careResponses.schedule,
        errors: [401, 404, 409],
      }),
    },
    "/pets/{petId}/care/schedules/{scheduleId}/cancel": {
      post: operation({
        summary: "Cancel future pending events and stop pending reminders",
        protected: true,
        pathIds: ["petId", "scheduleId"],
        body: careRequests.cancel,
        output: careResponses.schedule,
        errors: [401, 404, 409],
      }),
    },
    "/pets/{petId}/care/occurrences": {
      get: operation({
        summary:
          "Read bounded local-calendar range (up to 62 days; spring gap times omitted and fall overlap occurs once)",
        protected: true,
        pathIds: ["petId"],
        query: careQueryFields,
        output: z.union([
          careResponses.calendar,
          careResponses.calendarWithActions,
        ]),
        errors: [400, 401, 404],
      }),
    },
    "/pets/{petId}/care/today": {
      get: operation({
        summary:
          "Selected pet: exact local-day progress and at most eight previews per group within seven days either side",
        protected: true,
        pathIds: ["petId"],
        query: careTodayQueryFields,
        output: careResponses.today,
        errors: [400, 401, 404],
      }),
    },
    "/pets/{petId}/care/occurrences/{occurrenceId}/actions": {
      get: operation({
        summary: "Most recent twenty recorded occurrence actions, newest first",
        protected: true,
        pathIds: ["petId", "occurrenceId"],
        query: careActionHistoryQueryFields,
        output: careResponses.actionHistory,
        errors: [400, 401, 404],
      }),
      post: operation({
        summary:
          "Apply one versioned occurrence action with replay-safe command ID",
        protected: true,
        pathIds: ["petId", "occurrenceId"],
        body: careRequests.action,
        output: careResponses.actionAck,
        errors: [400, 401, 404, 409],
      }),
    },
    "/pets/{petId}/care/occurrences/{occurrenceId}/outcome": {
      put: operation({
        summary: "Record done or skipped once after a scheduled time",
        protected: true,
        pathIds: ["petId", "occurrenceId"],
        body: careRequests.outcome,
        output: careResponses.occurrence,
        errors: [401, 404, 409],
      }),
    },
    "/pets/{id}/overview": {
      get: operation({
        summary: "Pet profile, private avatar version and latest weight",
        protected: true,
        id: true,
        output: petResponses.overview,
        errors: [400, 401, 404],
      }),
    },
    "/pets/{id}": {
      get: operation({
        summary: "Read your own pet",
        protected: true,
        id: true,
        output: petResponses.pet,
        errors: [400, 401, 404],
      }),
      patch: operation({
        summary: "Update your own active pet",
        protected: true,
        id: true,
        body: petRequests.patchPet,
        output: petResponses.pet,
        errors: [401, 404, 409],
      }),
      delete: operation({
        summary: "Archive your own pet (idempotent; keeps history and photos)",
        protected: true,
        id: true,
        status: 204,
        errors: [400, 401, 404],
      }),
    },
  },
};
