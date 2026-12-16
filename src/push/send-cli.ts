import { CareReminderRunner } from "../care/reminders.js";
import { databaseUrl } from "../config.js";
import { Database } from "../database/database.js";
import { bindCarePush } from "./reminder-sender.js";
import { readPushVapid } from "./policy.js";
import { createWebPushTransport } from "./transport.js";

async function main() {
  if (process.env.BASYA_PUSH_ENABLED !== "true") return;
  const vapid = readPushVapid(process.env);
  if (!vapid) throw new Error("Missing push configuration");
  const database = new Database(databaseUrl(process.env.DATABASE_URL));
  try {
    const worker = new CareReminderRunner(
      database,
      bindCarePush(database, createWebPushTransport(vapid)),
    );
    process.stdout.write(
      "Care push attempts handled: " + (await worker.tick()).toString() + "\n",
    );
  } finally {
    await database.close();
  }
}

void main().catch(() => {
  process.stderr.write("CARE_PUSH_FAILED\n");
  process.exitCode = 1;
});
