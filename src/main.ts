import { avatarStorage } from "./attachments/storage.js";
import { createApp } from "./app.js";
import { googleVerifier } from "./auth/providers.js";
import { loadConfig } from "./config.js";
import { readPushPublicKey } from "./push/policy.js";

async function main() {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof Error)
      process.stderr.write("CONFIGURATION_ERROR: " + error.message + "\n");
    process.exitCode = 1;
    return;
  }
  const app = await createApp({
    avatarStore: avatarStorage(process.env),
    databaseUrl: config.databaseUrl,
    secret: config.secret,
    proxy: config.proxy,
    google: googleVerifier(config.clientIds),
    pushPublicKey: readPushPublicKey(process.env),
  });
  app.enableShutdownHooks();
  try {
    await app.listen(config.port, config.host);
  } catch (error) {
    await app.close();
    throw error;
  }
  process.stdout.write("BASYA_API_READY\n");
}

void main().catch(() => {
  process.stderr.write(
    "BASYA_STARTUP_FAILED: check connectivity and run migrations first.\n",
  );
  process.exitCode = 1;
});
