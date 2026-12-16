import { createECDH, ECDH } from "node:crypto";

export interface WebPushTarget {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}
export interface VapidKeys {
  readonly subject: string;
  readonly publicKey: string;
  readonly privateKey: string;
}

const hosts = new Map([
  ["fcm.googleapis.com", /^\/fcm\/send\/[A-Za-z0-9_:\-.%~]+$/u],
  [
    "updates.push.services.mozilla.com",
    /^\/wpush\/v\d+\/[A-Za-z0-9_:\-.%~]+$/u,
  ],
  ["web.push.apple.com", /^\/[A-Za-z0-9_:\-.%~]+$/u],
]);

export function approvedEndpoint(input: string): URL | undefined {
  if (!/^https:\/\/[\x21-\x7e]{1,2038}$/u.test(input)) return undefined;
  const url = URL.parse(input);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.href !== input ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    url.search ||
    !hosts.get(url.hostname)?.test(url.pathname)
  )
    return undefined;
  return url;
}

function base64(value: string, length: number): Buffer | undefined {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return undefined;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === length && bytes.toString("base64url") === value
    ? bytes
    : undefined;
}

function publicPoint(value: string): boolean {
  const bytes = base64(value, 65);
  if (bytes?.[0] !== 4) return false;
  try {
    ECDH.convertKey(bytes, "prime256v1");
    return true;
  } catch {
    return false;
  }
}

export function validTarget(target: WebPushTarget): boolean {
  return (
    approvedEndpoint(target.endpoint) !== undefined &&
    publicPoint(target.keys.p256dh) &&
    base64(target.keys.auth, 16) !== undefined
  );
}

export function readPushPublicKey(env: NodeJS.ProcessEnv): string | null {
  const configured = env.BASYA_PUSH_PUBLIC_KEY;
  return env.BASYA_PUSH_ENABLED === "true" &&
    configured &&
    publicPoint(configured)
    ? configured
    : null;
}

export function readPushVapid(env: NodeJS.ProcessEnv): VapidKeys | undefined {
  const publicKey = readPushPublicKey(env);
  const subject = env.BASYA_PUSH_SUBJECT ?? "";
  const privateKey = env.BASYA_PUSH_PRIVATE_KEY ?? "";
  const bytes = base64(privateKey, 32);
  if (
    !publicKey ||
    !bytes ||
    !/^mailto:[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9.-]{3,190}$/u.test(subject)
  )
    return undefined;
  try {
    const pair = createECDH("prime256v1");
    pair.setPrivateKey(bytes);
    if (pair.getPublicKey().toString("base64url") !== publicKey)
      return undefined;
    return { publicKey, privateKey, subject };
  } catch {
    return undefined;
  }
}
