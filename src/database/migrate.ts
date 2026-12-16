import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Pool } from "pg";
import { makePool } from "./database.js";
import { databaseUrl } from "../config.js";

const migrationsFolder = join(import.meta.dirname, "../../../migrations");
export async function applyMigrations(
  pool: Pool,
  folder = migrationsFolder,
): Promise<number> {
  const files = (await readdir(folder))
    .filter((file) => /^\d{3,}_[a-z0-9_]+\.sql$/u.test(file))
    .sort();
  if (!files.length) throw new Error("MIGRATIONS_MISSING");
  const client = await pool.connect();
  let discard = false;
  let appliedCount = 0;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(408341191)");
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp())",
    );
    const known = await client.query<{ name: string; sha256: string }>(
      "SELECT name, sha256 FROM schema_migrations",
    );
    const applied = new Map(
      known.rows.map(({ name, sha256 }) => [name, sha256]),
    );
    if (known.rows.some(({ name }) => !files.includes(name)))
      throw new Error("MIGRATION_HISTORY_MISMATCH");
    for (const file of files) {
      const source = await readFile(join(folder, file), "utf8");
      const digest = createHash("sha256").update(source).digest("hex");
      const before = applied.get(file);
      if (before === digest) continue;
      if (before !== undefined) throw new Error("APPLIED_MIGRATION_CHANGED");
      await client.query(source);
      await client.query(
        "INSERT INTO schema_migrations (name, sha256) VALUES ($1, $2)",
        [file, digest],
      );
      appliedCount++;
    }
    await client.query("COMMIT");
    return appliedCount;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

async function main() {
  const pool = makePool(
    databaseUrl(process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL),
  );
  try {
    const count = await applyMigrations(pool);
    process.stdout.write("Migrations applied: " + count + "\n");
  } finally {
    await pool.end();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  void main().catch(() => {
    process.stderr.write(
      "MIGRATION_FAILED: verify the database and migration history.\n",
    );
    process.exitCode = 1;
  });
}
