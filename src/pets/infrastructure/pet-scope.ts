import type { PoolClient } from "pg";

export async function lockOwnedPet(
  tx: PoolClient,
  ownerId: string,
  petId: string,
  exclusive = false,
) {
  const result = await tx.query<{ id: string; archived_at: Date | null }>(
    "SELECT id,archived_at FROM pets WHERE owner_id=$1 AND id=$2 " +
      (exclusive ? "FOR UPDATE" : "FOR KEY SHARE"),
    [ownerId, petId],
  );
  return result.rows[0];
}
