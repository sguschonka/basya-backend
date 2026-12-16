import { ApiError } from "../application/api-error.js";

export const authFailed = () => new ApiError(401, "AUTH_FAILED");
export const unauthenticated = () => new ApiError(401, "AUTH_REQUIRED");
export const temporaryAuthFailure = () =>
  new ApiError(503, "AUTH_TEMPORARILY_UNAVAILABLE", 2);
