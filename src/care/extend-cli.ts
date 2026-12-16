import { databaseUrl } from "../config.js";
import { Database } from "../database/database.js";
import { extendCareSchedules } from "./materialize.js";

async function main() {
  const db = new Database(databaseUrl(process.env.DATABASE_URL));
  try {
    process.stdout.write(
      "Care schedules extended: " + (await extendCareSchedules(db)) + "\n",
    );
  } finally {
    await db.close();
  }
}

void main().catch(() => {
  process.stderr.write("CARE_EXTENSION_FAILED\n");
  process.exitCode = 1;
});
