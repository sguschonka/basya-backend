import type { PoolClient } from "pg";
import { ApiError } from "../../application/api-error.js";
import { lockOwnedPet } from "../infrastructure/pet-scope.js";

export const petArchived = () => new ApiError(409, "PET_ARCHIVED");

export async function requireOwnedPet(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  write: boolean,
  missingCode = "PET_NOT_FOUND",
) {
  const scope = await lockOwnedPet(tx, ownerId, petId, write);
  if (!scope) throw new ApiError(404, missingCode);
  if (write && scope.archived_at) throw petArchived();
  return scope;
}
