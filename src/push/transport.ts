import { lookup } from "node:dns";
import { request } from "node:https";
import { BlockList } from "node:net";
import { generateRequestDetails } from "web-push";

import { approvedEndpoint, validTarget } from "./policy.js";
import type { VapidKeys, WebPushTarget } from "./policy.js";

export type { VapidKeys, WebPushTarget } from "./policy.js";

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
