import type { PoolClient } from "pg";

export async function zoneExists(tx: PoolClient, zone: string) {
  const available = await tx.query(
    "SELECT 1 FROM pg_timezone_names WHERE name=$1",
    [zone],
  );
  return Boolean(available.rowCount);
}
