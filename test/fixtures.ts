import { randomBytes } from "node:crypto";

export const testKey = randomBytes(32);
export const password = "synthetic longer password 42";
export const alternatePassword = "another synthetic long password";
export const fixtureEmail = (name: string) => name + "@example.test";

export function integrationDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url)
    throw new Error(
      "TEST_DATABASE_URL must target the disposable loopback PG fixture",
    );
  const parsed = new URL(url);
  if (
    parsed.protocol !== "postgresql:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.username !== "basya_fixture" ||
    !/^\/basya_fixture_[a-z0-9_]+$/.test(parsed.pathname) ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      "Refusing integration tests outside the disposable PG fixture",
    );
  }
  if (!process.env.TEST_RUNTIME_DATABASE_URL) return url;
  const provided = new URL(process.env.TEST_RUNTIME_DATABASE_URL);
  if (
    provided.protocol !== parsed.protocol ||
    provided.host !== parsed.host ||
    provided.pathname !== parsed.pathname ||
    provided.username !== "basya_fixture_runtime" ||
    provided.search ||
    provided.hash
  ) {
    throw new Error(
      "Refusing runtime credentials for a different integration fixture",
    );
  }
  return url;
}
