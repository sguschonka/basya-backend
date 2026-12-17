import { Database } from "../database/database.js";
import { databaseUrl } from "../config.js";
import { avatarStorage } from "./storage.js";
import { cleanupAvatars } from "./avatars.js";
async function run() {
  const store = avatarStorage(process.env);
  if (!store) throw new Error("AVATAR_CONFIG");
  const db = new Database(databaseUrl(process.env.DATABASE_URL));
  try {
    const result = await cleanupAvatars(db, store);
    console.log(result);
    if (result.failed) process.exitCode = 1;
  } finally {
    await db.close();
  }
}
void run().catch(() => {
  console.error("AVATAR_CLEANUP_FAILED");
  process.exitCode = 1;
});
