import type { PoolClient } from "pg";

import { Database } from "../database/database.js";
import type { PushReference } from "../push/contracts.js";
import { CareClock, careClock } from "./clock.js";

export interface CareReminder {
  ownerId: string;
  petId: string;
  occurrenceId: string;
  // Deliberately no labels, schedule details, notes or dose info.
  kind: "care";
}
export type ReminderResult =
  "accepted" | "retryable-rejected" | "stopped" | "unknown";
export interface ReminderPort {
  send(reminder: CareReminder, signal: AbortSignal): Promise<ReminderResult>;
}
interface ReminderTiming {
  readonly scheduledAt: Date;
  readonly expiresAt: Date;
  readonly now: Date;
}
interface PreparedReminder {
  readonly binding: PushReference;
  readonly send: (signal: AbortSignal) => Promise<ReminderResult>;
}
export interface BoundReminderPort {
  prepare(
    transaction: PoolClient,
    reminder: CareReminder,
    timing: ReminderTiming,
    binding: PushReference | null,
  ): Promise<PreparedReminder | undefined>;
}

interface Candidate {
  owner_id: string;
  pet_id: string;
  id: string;
}
interface ReadyCandidate {
  scheduled_at: Date;
  reminder_until: Date;
  reminder_at: Date;
  push_subscription_id: string | null;
  push_subscription_version: number | null;
}
interface Attempt extends Candidate {
  reminder_attempt: number;
  send: (signal: AbortSignal) => Promise<ReminderResult>;
}
const batchLimit = 16;
const attemptLimit = 3;
const claimSeconds = 60;
const sendLimitMs = 10000;

async function deliver(attempt: Attempt): Promise<ReminderResult> {
  const signal = AbortSignal.timeout(sendLimitMs);
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      attempt.send(signal),
      new Promise<ReminderResult>((resolve) => {
        abort = () => resolve("unknown");
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } catch {
    return "unknown";
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

// Running requires an explicitly provided port. The API never starts a timer.
export class CareReminderRunner {
  constructor(
    private readonly db: Database,
    private readonly sender?: ReminderPort | BoundReminderPort,
    private readonly clock: CareClock = careClock,
  ) {}

  async tick(): Promise<number> {
    const sender = this.sender;
    if (!sender) return 0;
    await this.stopExpired();
    let handled = 0;
    while (handled < batchLimit) {
      const attempt = await this.reserve(sender);
      if (!attempt) break;
      await this.finish(attempt, await deliver(attempt));
      handled++;
    }
    return handled;
  }

  private async stopExpired() {
    await this.db.transaction(async (tx) => {
      const now = await this.clock(tx);
      await tx.query(
        "WITH expiry AS (" +
          " SELECT owner_id,pet_id,id FROM care_occurrences WHERE reminder_at<=$1 AND (" +
          " reminder_state='sending' OR (reminder_state='pending' AND (status<>'pending' OR reminder_until<=$1)))" +
          " ORDER BY reminder_at,id LIMIT 200 FOR UPDATE SKIP LOCKED)" +
          " UPDATE care_occurrences o SET reminder_state='stopped',reminder_at=NULL FROM expiry e" +
          " WHERE (o.owner_id,o.pet_id,o.id)=(e.owner_id,e.pet_id,e.id)",
        [now],
      );
    });
  }

  private async reserve(
    sender: ReminderPort | BoundReminderPort,
  ): Promise<Attempt | undefined> {
    return this.db.transaction(async (tx) => {
      const candidates = await tx.query<Candidate>(
        "SELECT owner_id,pet_id,id FROM care_occurrences WHERE reminder_state='pending' AND status='pending' " +
          "AND reminder_at<=$1 AND reminder_until>$1 AND reminder_attempt<$2 ORDER BY reminder_at,id LIMIT $3",
        [await this.clock(tx), attemptLimit, batchLimit],
      );
      for (const candidate of candidates.rows) {
        if ("prepare" in sender) {
          // Serialize the bound target with logout, replacement and account
          // deletion under the same owner-first lock used by care writes.
          const owner = await tx.query(
            "SELECT id FROM accounts WHERE id=$1 FOR SHARE",
            [candidate.owner_id],
          );
          if (!owner.rows[0]) continue;
        }
        const key = [candidate.owner_id, candidate.pet_id, candidate.id];
        const planned = (
          await tx.query<ReadyCandidate>(
            "SELECT scheduled_at,reminder_at,reminder_until,push_subscription_id,push_subscription_version FROM care_occurrences " +
              "WHERE owner_id=$1 AND pet_id=$2 AND id=$3 AND reminder_state='pending' AND status='pending' AND reminder_attempt<$4 FOR UPDATE SKIP LOCKED",
            [...key, attemptLimit],
          )
        ).rows[0];
        if (!planned) continue;

        const now = await this.clock(tx);
        if (planned.reminder_at > now || planned.reminder_until <= now)
          continue;
        const reminder: CareReminder = {
          ownerId: candidate.owner_id,
          petId: candidate.pet_id,
          occurrenceId: candidate.id,
          kind: "care",
        };
        const before =
          planned.push_subscription_id === null ||
          planned.push_subscription_version === null
            ? null
            : {
                id: planned.push_subscription_id,
                version: planned.push_subscription_version,
              };
        const prepared =
          "prepare" in sender
            ? await sender.prepare(
                tx,
                reminder,
                {
                  scheduledAt: planned.scheduled_at,
                  expiresAt: planned.reminder_until,
                  now,
                },
                before,
              )
            : undefined;
        if ("prepare" in sender && !prepared) {
          await tx.query(
            "UPDATE care_occurrences SET reminder_state='stopped',reminder_at=NULL WHERE owner_id=$1 AND pet_id=$2 AND id=$3",
            key,
          );
          continue;
        }
        if (!("prepare" in sender) && before !== null) continue;
        const marked = (
          await tx.query<{ reminder_attempt: number }>(
            "UPDATE care_occurrences SET reminder_state='sending',reminder_attempt=reminder_attempt+1," +
              "reminder_at=$4::timestamptz+($5::integer*interval '1 second'),push_subscription_id=$6,push_subscription_version=$7 " +
              "WHERE owner_id=$1 AND pet_id=$2 AND id=$3 AND reminder_at<=$4 AND reminder_until>$4 RETURNING reminder_attempt",
            [
              ...key,
              now,
              claimSeconds,
              prepared?.binding.id ?? null,
              prepared?.binding.version ?? null,
            ],
          )
        ).rows[0];
        if (!marked) continue;
        if (prepared) return { ...candidate, ...marked, send: prepared.send };
        if (!("prepare" in sender))
          return {
            ...candidate,
            ...marked,
            send: (signal) => sender.send(reminder, signal),
          };
      }
      return undefined;
    });
  }

  private async finish(attempt: Attempt, result: ReminderResult) {
    await this.db.transaction(async (tx) => {
      const now = await this.clock(tx);
      const retryAt = new Date(
        now.valueOf() + (attempt.reminder_attempt === 1 ? 2 : 5) * 60000,
      );
      await tx.query(
        "UPDATE care_occurrences SET " +
          " reminder_state=CASE WHEN $5='accepted' THEN 'sent'" +
          " WHEN $5='retryable-rejected' AND reminder_attempt<$6 AND status='pending'" +
          " AND $7<reminder_until THEN 'pending' ELSE 'stopped' END," +
          " reminder_at=CASE WHEN $5='retryable-rejected' AND reminder_attempt<$6 AND status='pending'" +
          " AND $7<reminder_until THEN $7 ELSE NULL END" +
          " WHERE owner_id=$1 AND pet_id=$2 AND id=$3 AND reminder_attempt=$4 AND reminder_state='sending'",
        [
          attempt.owner_id,
          attempt.pet_id,
          attempt.id,
          attempt.reminder_attempt,
          result,
          attemptLimit,
          retryAt,
        ],
      );
    });
  }
}
