import { ApiError } from "../application/api-error.js";
import type { Database } from "../database/database.js";
import { scopedHash } from "./crypto.js";

const policies = {
  register: { address: [5, 900], ip: [30, 900] },
  login: { address: [8, 900], ip: [60, 900] },
  google: { address: null, ip: [40, 300] },
  delete: { address: [8, 900], ip: [30, 900] },
  challenge: { address: [6, 300], ip: [30, 300] },
} as const;

export type RateAction = keyof typeof policies;

export class AuthRate {
  constructor(
    private readonly db: Database,
    private readonly key: Buffer,
  ) {}

  async reserve(
    action: RateAction,
    ip: string,
    address?: string,
  ): Promise<void> {
    const policy = policies[action];
    const buckets = [
      { kind: "ip", value: ip, rule: policy.ip },
      ...(address && policy.address
        ? [{ kind: "identity", value: address, rule: policy.address }]
        : []),
    ];
    const wait = await this.db.transaction(async (tx) => {
      let result = 0;
      // Every request uses the same lock order: IP before identity.
      for (const {
        kind,
        value,
        rule: [limit, seconds],
      } of buckets) {
        const key = scopedHash(this.key, "rate-v1", action, kind, value);
        const changed = await tx.query<{ hits: number; retry: number }>(
          `INSERT INTO auth_rate_limits AS lim (bucket_key, hits, expires_at)
           VALUES ($1, 1, clock_timestamp() + ($2::integer * interval '1 second'))
           ON CONFLICT (bucket_key) DO UPDATE SET
             hits = CASE WHEN lim.expires_at <= clock_timestamp() THEN 1 ELSE least(lim.hits + 1, $3::integer + 1) END,
             expires_at = CASE WHEN lim.expires_at <= clock_timestamp()
                 THEN clock_timestamp() + ($2::integer * interval '1 second') ELSE lim.expires_at END
           RETURNING hits, greatest(1, ceil(extract(epoch FROM (expires_at - clock_timestamp())))::integer) AS retry`,
          [key, seconds, limit],
        );
        const row = changed.rows[0]!;
        if (row.hits > limit) {
          // An exhausted IP cannot create unlimited fresh identity rows.
          result = row.retry;
          break;
        }
      }
      return result;
    });
    if (wait) throw new ApiError(429, "AUTH_RATE_LIMITED", wait);
  }
}
