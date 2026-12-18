import type { PoolClient } from "pg";

import { lockOwnedPet } from "../pets/infrastructure/pet-scope.js";
import { Database } from "../database/database.js";
import { CareClock, careClock } from "./clock.js";
import {
  claimReminder,
  finishReminder,
  listDueReminders,
  lockPendingReminder,
  lockReminderOwner,
  stopExpiredReminders,
  stopPendingReminder,
  type ReminderBinding,
  type ReminderCandidate,
  type ReminderClaim,
  type ReminderResult,
} from "./infrastructure/reminder-repository.js";

export type { ReminderResult } from "./infrastructure/reminder-repository.js";

export interface CareReminder {
  ownerId: string;
  petId: string;
  occurrenceId: string;
  // Deliberately no labels, schedule details, notes or dose info.
  kind: "care";
}
export interface ReminderPort {
  send(reminder: CareReminder, signal: AbortSignal): Promise<ReminderResult>;
}
interface ReminderTiming {
  readonly scheduledAt: Date;
  readonly expiresAt: Date;
  readonly now: Date;
}
interface PreparedReminder {
  readonly binding: ReminderBinding;
  readonly send: (signal: AbortSignal) => Promise<ReminderResult>;
}
export interface BoundReminderPort {
  prepare(
    transaction: PoolClient,
    reminder: CareReminder,
    timing: ReminderTiming,
    binding: ReminderBinding | null,
  ): Promise<PreparedReminder | undefined>;
}

interface Attempt extends ReminderCandidate, ReminderClaim {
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
      await stopExpiredReminders(tx, await this.clock(tx));
    });
  }

  private async reserve(
    sender: ReminderPort | BoundReminderPort,
  ): Promise<Attempt | undefined> {
    return this.db.transaction(async (tx) => {
      const candidates = await listDueReminders(
        tx,
        await this.clock(tx),
        attemptLimit,
        batchLimit,
      );
      for (const candidate of candidates) {
        if ("prepare" in sender) {
          // Serialize the bound target with logout, replacement and account
          // deletion under the same owner-first lock used by care writes.
          if (!(await lockReminderOwner(tx, candidate.owner_id))) continue;
        }
        const pet = await lockOwnedPet(
          tx,
          candidate.owner_id,
          candidate.pet_id,
        );
        if (!pet || pet.archived_at) continue;
        const planned = await lockPendingReminder(tx, candidate, attemptLimit);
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
          await stopPendingReminder(tx, candidate);
          continue;
        }
        if (!("prepare" in sender) && before !== null) continue;
        const marked = await claimReminder(
          tx,
          candidate,
          now,
          claimSeconds,
          prepared?.binding ?? null,
        );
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
      await finishReminder(tx, attempt, result, attemptLimit, retryAt);
    });
  }
}
