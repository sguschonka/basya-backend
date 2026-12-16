import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { TokenPayload } from "google-auth-library";
import { verifiedGoogleIdentity } from "../src/auth/providers.js";
import {
  bearerToken,
  digestToken,
  PasswordWork,
  randomToken,
  scopedHash,
} from "../src/auth/crypto.js";
import { loadConfig } from "../src/config.js";
import { emailAddress } from "../src/auth/contracts.js";

const clientId = "synthetic-client.apps.googleusercontent.com";
const now = 1797440000;
const good = {
  iss: "https://accounts.google.com",
  aud: clientId,
  sub: "synthetic-subject",
  iat: now - 25,
  exp: now + 3600,
  email: "Owner@gmail.com",
  email_verified: true,
} satisfies TokenPayload;

void test("Google claim policy requires issuer, exact audience, lifetime and verified email", () => {
  assert.deepEqual(verifiedGoogleIdentity(good, [clientId], now), {
    sub: "synthetic-subject",
    email: "owner@gmail.com",
  });
  for (const overrides of [
    { iss: "https://example.test" },
    { aud: clientId + ".example.test" },
    { azp: "different.apps.googleusercontent.com" },
    { exp: now },
    { iat: now + 61 },
    { email_verified: false },
    { email: "invalid" },
    { sub: "" },
  ]) {
    assert.equal(
      verifiedGoogleIdentity({ ...good, ...overrides }, [clientId], now),
      null,
    );
  }
  assert.deepEqual(
    verifiedGoogleIdentity(
      { ...good, email: "owner@example.test" },
      [clientId],
      now,
    ),
    {
      sub: "synthetic-subject",
      email: "owner@example.test",
    },
  );
});

void test("Google deletion proof keeps only canonical opaque nonce format", () => {
  const nonce = randomToken();
  const proof = { ...good, nonce };
  assert.equal(verifiedGoogleIdentity(proof, [clientId], now)?.nonce, nonce);
  assert.equal(
    verifiedGoogleIdentity({ ...proof, nonce: "malformed" }, [clientId], now)
      ?.nonce,
    undefined,
  );
});

void test("configuration fails with safe errors when providers or requirements are missing", () => {
  const config = {
    APP_ENV: "development",
    DATABASE_URL: "postgresql://fixture@127.0.0.1/basya_fixture_config",
    AUTH_HMAC_KEY: randomBytes(32).toString("hex"),
    GOOGLE_CLIENT_IDS: clientId,
  };
  assert.deepEqual(loadConfig(config).clientIds, [clientId]);
  assert.throws(() => loadConfig({ ...config, APP_ENV: "test" }), /APP_ENV/u);
  assert.throws(
    () => loadConfig({ ...config, GOOGLE_CLIENT_IDS: "" }),
    /GOOGLE_CLIENT_IDS is required/u,
  );
  assert.throws(
    () => loadConfig({ ...config, TRUSTED_PROXY_IP: "*" }),
    /TRUSTED_PROXY_IP/u,
  );
  assert.throws(
    () => loadConfig({ ...config, DATABASE_URL: "synthetic private marker" }),
    /^Error: DATABASE_URL is missing or invalid$/u,
  );
});

void test("opaque token checks and separate purpose hashes", () => {
  const token = randomToken();
  assert.equal(bearerToken("Bearer " + token), token);
  assert.equal(bearerToken("Bearer " + token + "="), null);
  assert.equal(bearerToken(token), null);
  assert.equal(bearerToken("Bearer " + token + " extra"), null);
  assert.equal(digestToken(token).length, 32);
  const key = randomBytes(32);
  assert.notDeepEqual(
    scopedHash(key, "challenge", token),
    scopedHash(key, "rate", token),
  );
  assert.notDeepEqual(
    scopedHash(key, "challenge", "ab", "c"),
    scopedHash(key, "challenge", "a", "bc"),
  );
});

void test("scrypt records are salted, invalid records and unknown credentials do dummy verifications", async () => {
  const work = new PasswordWork();
  const phrase = "synthetic test password with a space";
  const result = await work.hash(phrase);
  assert.match(result, /^scrypt-v1\$[a-f0-9]{32}\$[a-f0-9]{64}$/u);
  assert.notEqual(result, await work.hash(phrase));
  assert.equal(await work.verify(phrase, result), true);
  assert.equal(await work.verify(phrase + " ", result), false);
  assert.equal(await work.verify(phrase, undefined), false);
  assert.equal(await work.verify(phrase, "obsolete"), false);
});

void test("canonical email accepts ordinary mailbox notation and rejects display lists or quoted forms", () => {
  assert.equal(
    emailAddress.parse("  Owner+Tag@Example.Test "),
    "owner+tag@example.test",
  );
  for (const address of [
    "a..b@example.test",
    "display <a@example.test>",
    "a@example.test,b@example.test",
    "a@-example.test",
    "K@example.test",
    "a@foo",
  ]) {
    assert.equal(emailAddress.safeParse(address).success, false);
  }
});
