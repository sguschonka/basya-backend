import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
} from "@nestjs/common";
import { Response } from "express";
import { z } from "zod";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfter?: number,
  ) {
    super(code);
  }
}

export const invalidInput = () => new ApiError(400, "INVALID_INPUT");
export const authFailed = () => new ApiError(401, "AUTH_FAILED");
export const unauthenticated = () => new ApiError(401, "AUTH_REQUIRED");
export const temporaryAuthFailure = () =>
  new ApiError(503, "AUTH_TEMPORARILY_UNAVAILABLE", 2);

export function parse<T extends z.ZodType>(
  schema: T,
  value: unknown,
): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw invalidInput();
  return result.data;
}

@Catch()
export class PublicErrorFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    if (error instanceof ApiError) {
      if (error.retryAfter)
        response.setHeader("Retry-After", String(error.retryAfter));
      if (error.status === 401)
        response.setHeader("WWW-Authenticate", "Bearer");
      response.status(error.status).json({ code: error.code });
      return;
    }
    if (error instanceof HttpException) {
      const status = error.getStatus();
      if (status === 404) {
        response.status(404).json({ code: "NOT_FOUND" });
        return;
      }
      if (status === 400) {
        response.status(400).json({ code: "INVALID_INPUT" });
        return;
      }
    }
    process.stderr.write("UNEXPECTED_REQUEST_FAILURE\n");
    response.status(500).json({ code: "INTERNAL_ERROR" });
  }
}
