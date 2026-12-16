import { pathToFileURL } from "node:url";
import { Database } from "./database.js";
import { databaseUrl } from "../config.js";

const resources = [
  ["auth_rate_limits", "bucket_key"],
  ["auth_sessions", "token_hash"],
] as const;

// Call periodically at deployment; hard per-run cap, no active payloads or row values logged.
export async function cleanupExpired(database: Database): Promise<number> {
  let count = 0;
  for (const [table, key] of resources) {
    const batch = await database.pool.query(
      "DELETE FROM " +
        table +
        " WHERE expires_at <= statement_timestamp() AND " +
        key +
        " IN (" +
        "SELECT " +
        key +
        " FROM " +
        table +
        " WHERE expires_at <= statement_timestamp() " +
        "ORDER BY expires_at, " +
        key +
        " LIMIT 500 FOR UPDATE SKIP LOCKED)",
    );
    count += batch.rowCount ?? 0;
  }
  return count;
}

async function main() {
  const database = new Database(databaseUrl(process.env.DATABASE_URL));
  try {
    process.stdout.write(
      "Expired authentication rows removed: " +
        (await cleanupExpired(database)) +
        "\n",
    );
  } finally {
    await database.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  void main().catch(() => {
    process.stderr.write("AUTH_CLEANUP_FAILED\n");
    process.exitCode = 1;
  });
}
