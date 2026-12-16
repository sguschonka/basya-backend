import { isIP } from "node:net";

export function databaseUrl(value: string | undefined): string {
  let valid = false;
  if (value) {
    try {
      const url = new URL(value);
      valid =
        ["postgresql:", "postgres:"].includes(url.protocol) &&
        !!url.hostname &&
        url.pathname.length > 1;
    } catch {
      /* do not expose the source URL */
    }
  }
  if (!valid || !value) throw new Error("DATABASE_URL is missing or invalid");
  return value;
}

function required(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name]?.trim();
  if (!value) throw new Error(name + " is required");
  return value;
}

function port(value: string, name: string) {
  if (!/^\d{1,5}$/u.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error(name + " is invalid");
  }
  return Number(value);
}

export function loadConfig(env: NodeJS.ProcessEnv) {
  if (env.APP_ENV !== "production" && env.APP_ENV !== "development") {
    throw new Error("APP_ENV must be development or production");
  }
  const key = required(env, "AUTH_HMAC_KEY");
  if (
    !/^[a-f0-9]{64}$/iu.test(key) ||
    /^(.)(\1){63}$/u.test(key.toLowerCase())
  ) {
    throw new Error("AUTH_HMAC_KEY must be a random 32-byte hex value");
  }
  const clientIds = [
    ...new Set(
      required(env, "GOOGLE_CLIENT_IDS")
        .split(",")
        .map((item) => item.trim()),
    ),
  ];
  if (
    clientIds.length > 10 ||
    !clientIds.every((id) =>
      /^[a-z0-9-]{10,180}\.apps\.googleusercontent\.com$/u.test(id),
    )
  ) {
    throw new Error(
      "GOOGLE_CLIENT_IDS contains an invalid Google OAuth client ID",
    );
  }
  const proxy = env.TRUSTED_PROXY_IP?.trim() || undefined;
  if (proxy && !isIP(proxy))
    throw new Error("TRUSTED_PROXY_IP must be one exact IP address");
  const host = env.HOST?.trim() || "127.0.0.1";
  if (!isIP(host)) throw new Error("HOST must be an IP address");
  return {
    clientIds,
    host,
    proxy,
    port: port(env.PORT ?? "3000", "PORT"),
    databaseUrl: databaseUrl(env.DATABASE_URL),
    secret: Buffer.from(key, "hex"),
  };
}
