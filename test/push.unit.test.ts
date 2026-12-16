import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  approvedEndpoint,
  readPushPublicKey,
  readPushVapid,
  validTarget,
} from "../src/push/transport.js";

const keypair = () => {
  const key = createECDH("prime256v1");
  return {
    publicKey: key.generateKeys().toString("base64url"),
    privateKey: key.getPrivateKey().toString("base64url"),
  };
};

void test("push stays off without explicit flag and matching worker key pair", () => {
  const pair = keypair();
  assert.equal(
    readPushPublicKey({ BASYA_PUSH_PUBLIC_KEY: pair.publicKey }),
    null,
  );
  const common = {
    BASYA_PUSH_ENABLED: "true",
    BASYA_PUSH_PUBLIC_KEY: pair.publicKey,
  };
  assert.equal(readPushPublicKey(common), pair.publicKey);
  assert.equal(readPushVapid(common), undefined);
  const rest = {
    BASYA_PUSH_SUBJECT: "mailto:owner@example.test",
    BASYA_PUSH_PRIVATE_KEY: pair.privateKey,
  };
  assert.deepEqual(readPushVapid({ ...common, ...rest }), {
    subject: "mailto:owner@example.test",
    ...pair,
  });
  assert.equal(
    readPushVapid({
      ...common,
      ...rest,
      BASYA_PUSH_PRIVATE_KEY: keypair().privateKey,
    }),
    undefined,
  );
});

void test("push accepts supported HTTPS endpoints and authentic P-256 subscription shape", () => {
  const endpoint = "https://fcm.googleapis.com/fcm/send/synthetic-only";
  const keys = {
    p256dh: keypair().publicKey,
    auth: randomBytes(16).toString("base64url"),
  };
  assert.equal(approvedEndpoint(endpoint)?.hostname, "fcm.googleapis.com");
  assert(approvedEndpoint("https://web.push.apple.com/synthetic-only"));
  assert.equal(
    approvedEndpoint("https://push.example.test/synthetic-only"),
    undefined,
  );
  assert.equal(
    approvedEndpoint("https://fcm.googleapis.com/unrelated/synthetic-only"),
    undefined,
  );
  assert.equal(
    approvedEndpoint("http://web.push.apple.com/synthetic-only"),
    undefined,
  );
  assert.equal(
    approvedEndpoint("https://web.push.apple.com/synthetic-only?data=unused"),
    undefined,
  );
  assert.equal(validTarget({ endpoint, keys }), true);
  assert.equal(
    validTarget({ endpoint, keys: { ...keys, auth: "invalid" } }),
    false,
  );
});
