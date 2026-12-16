import { createECDH, ECDH } from "node:crypto";
import { lookup } from "node:dns";
import { request } from "node:https";
import { BlockList } from "node:net";
import { generateRequestDetails } from "web-push";

export interface WebPushTarget {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}
export interface VapidKeys {
  readonly subject: string;
  readonly publicKey: string;
  readonly privateKey: string;
}
export type WebPushResult =
  "accepted" | "endpoint-expired" | "retryable-rejected" | "unknown";
export interface WebPushTransport {
  send(
    target: WebPushTarget,
    ttl: number,
    signal: AbortSignal,
  ): Promise<WebPushResult>;
}

export const PRIVATE_CARE_PUSH = { version: 1, kind: "care" } as const;
const pushPayload = JSON.stringify(PRIVATE_CARE_PUSH);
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

const reserved = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  reserved.addSubnet(address, bits);

export function createWebPushTransport(
  vapidDetails: VapidKeys,
): WebPushTransport {
  return {
    async send(target, ttl, signal) {
      const endpoint = approvedEndpoint(target.endpoint);
      if (
        !endpoint ||
        !validTarget(target) ||
        !Number.isSafeInteger(ttl) ||
        ttl < 1 ||
        ttl > 1800 ||
        signal.aborted
      )
        return "unknown";
      try {
        const format = generateRequestDetails(target, pushPayload, {
          TTL: ttl,
          vapidDetails,
        });
        return await new Promise<WebPushResult>((resolve) => {
          const outbound = request(
            endpoint,
            {
              method: "POST",
              headers: format.headers,
              agent: false,
              family: 4,
              signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
              // Trusted vendor origin, TLS, literal IPv4 lookup with public-only egress.
              // Never follow redirects, use a proxy, buffer bodies, or log SDK errors.
              lookup(hostname, _options, done) {
                lookup(hostname, { family: 4 }, (error, address) => {
                  if (error || reserved.check(address))
                    done(new Error("PUSH_EGRESS_UNAVAILABLE"), "", 4);
                  else done(null, address, 4);
                });
              },
            },
            (response) => {
              const code = response.statusCode ?? 0;
              resolve(
                code >= 200 && code < 300
                  ? "accepted"
                  : code === 404 || code === 410
                    ? "endpoint-expired"
                    : code === 429
                      ? "retryable-rejected"
                      : "unknown",
              );
              response.destroy();
            },
          );
          outbound.once("error", () => {
            resolve("unknown");
          });
          outbound.end(format.body);
        });
      } catch {
        return "unknown";
      }
    },
  };
}
