import type { BoundReminderPort } from "../care/reminders.js";
import { Database } from "../database/database.js";
import type { PushReference } from "./contracts.js";
import { disable } from "./subscriptions.js";
import type { WebPushTransport } from "./transport.js";

interface BoundDevice extends PushReference {
  readonly session_hash: Buffer;
}
interface DeviceCredentials {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth_secret: string;
}

export function bindCarePush(
  database: Database,
  transport: WebPushTransport,
): BoundReminderPort {
  return {
    async prepare(tx, reminder, timing, previous) {
      // Do not choose a freshly opted-in device for a reminder already due.
      // For a definite-rejection retry, the earlier destination is immutable.
      const due = [
        reminder.ownerId,
        timing.scheduledAt,
        timing.now,
        previous?.id ?? null,
        previous?.version ?? null,
      ];
      const device = (
        await tx.query<BoundDevice>(
          "SELECT id,version,session_hash FROM care_push_subscriptions WHERE owner_id=$1 AND revoked_at IS NULL AND enabled_at<=$2 " +
            "AND (endpoint_expires_at IS NULL OR endpoint_expires_at>$3) " +
            "AND ($4::uuid IS NULL OR (id=$4 AND version=$5))",
          due,
        )
      ).rows[0];
      if (!device) return undefined;
      const session = await tx.query(
        "SELECT token_hash FROM auth_sessions WHERE account_id=$1 AND token_hash=$2 AND expires_at>$3 FOR SHARE",
        [reminder.ownerId, device.session_hash, timing.now],
      );
      if (!session.rows[0]) return undefined;
      const keys = (
        await tx.query<DeviceCredentials>(
          "SELECT endpoint,p256dh,auth_secret FROM care_push_subscriptions " +
            "WHERE owner_id=$1 AND id=$2 AND version=$3 AND session_hash=$4 AND revoked_at IS NULL FOR SHARE",
          [reminder.ownerId, device.id, device.version, device.session_hash],
        )
      ).rows[0];
      const ttl = Math.min(
        1800,
        Math.floor(
          (timing.expiresAt.valueOf() - timing.now.valueOf() - 5000) / 1000,
        ),
      );
      if (!keys || ttl < 1) return undefined;
      const binding = { id: device.id, version: device.version };
      return {
        binding,
        async send(signal) {
          const result = await transport.send(
            {
              endpoint: keys.endpoint,
              keys: { p256dh: keys.p256dh, auth: keys.auth_secret },
            },
            ttl,
            signal,
          );
          if (result === "endpoint-expired") {
            await database.transaction((client) =>
              disable(client, reminder.ownerId, binding),
            );
            return "stopped";
          }
          return result;
        },
      };
    },
  };
}
