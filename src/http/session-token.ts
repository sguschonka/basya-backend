import { Request } from "express";
import { bearerToken } from "../auth/crypto.js";
import { unauthenticated } from "./error.js";

export function requireSessionToken(req: Request): string {
  const value = bearerToken(req.headers.authorization);
  if (!value) throw unauthenticated();
  return value;
}
