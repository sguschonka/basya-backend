import { Database } from "../database/database.js";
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
interface Attempt {
  owner_id: string;
  pet_id: string;
  id: string;
  reminder_attempt: number;
}
const batchLimit = 16;
const attemptLimit = 3;
const claimSeconds = 60;
const sendLimitMs = 10000;

async function deliver(
  sender: ReminderPort,
  attempt: Attempt,
): Promise<ReminderResult> {
  const signal = AbortSignal.timeout(sendLimitMs);
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      sender.send(
        {
          ownerId: attempt.owner_id,
          petId: attempt.pet_id,
          occurrenceId: attempt.id,
          kind: "care",
        },
        signal,
      ),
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

// Not wired to an environment flag, external provider or automatic loop in BE-02.
// Explicitly passing a fake port exercises the exact durability/worker state machine.
export class CareReminderRunner {
  constructor(
    private readonly db: Database,
    private readonly sender?: ReminderPort,
    private readonly clock: CareClock = careClock,
  ) {}

  async tick(): Promise<number> {
    const sender = this.sender;
    if (!sender) return 0;
    await this.stopExpired();
    let handled = 0;
    while (handled < batchLimit) {
      const attempt = await this.reserve();
      if (!attempt) break;
      await this.finish(attempt, await deliver(sender, attempt));
      handled++;
    }
    return handled;
  }

  private async stopExpired() {
    await this.db.transaction(async (tx) => {
      const now = await this.clock(tx);
      await tx.query(
        `WITH expiry AS (
          SELECT owner_id,pet_id,id FROM care_occurrences
          WHERE reminder_at <= $1 AND (
            reminder_state='sending' OR
            (reminder_state='pending' AND (status<>'pending' OR reminder_until<=$1))
          )
          ORDER BY reminder_at LIMIT 200 FOR UPDATE SKIP LOCKED
        )
        UPDATE care_occurrences o SET reminder_state='stopped',reminder_at=NULL
        FROM expiry e WHERE (o.owner_id,o.pet_id,o.id)=(e.owner_id,e.pet_id,e.id)`,
        [now],
      );
    });
  }

  private async reserve(): Promise<Attempt | undefined> {
    return this.db.transaction(async (tx) => {
      const now = await this.clock(tx);
      const changed = await tx.query<Attempt>(
        `WITH due AS (
          SELECT owner_id,pet_id,id FROM care_occurrences
          WHERE reminder_state='pending' AND status='pending' AND reminder_at<=$1
            AND reminder_until>$1
            AND reminder_attempt<$2
          ORDER BY reminder_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        UPDATE care_occurrences o SET reminder_state='sending',reminder_attempt=o.reminder_attempt+1,
            reminder_at=$1+($3::integer*interval '1 second')
        FROM due d WHERE (o.owner_id,o.pet_id,o.id)=(d.owner_id,d.pet_id,d.id)
        RETURNING o.owner_id,o.pet_id,o.id,o.reminder_attempt`,
        [now, attemptLimit, claimSeconds],
      );
      return changed.rows[0];
    });
  }

  private async finish(attempt: Attempt, result: ReminderResult) {
    await this.db.transaction(async (tx) => {
      const now = await this.clock(tx);
      const retryAt = new Date(
        now.valueOf() + (attempt.reminder_attempt === 1 ? 2 : 5) * 60000,
      );
      await tx.query(
        `UPDATE care_occurrences SET
          reminder_state=CASE WHEN $5='accepted' THEN 'sent'
             WHEN $5='retryable-rejected' AND reminder_attempt<$6 AND status='pending'
                  AND $7<reminder_until THEN 'pending'
             ELSE 'stopped' END,
          reminder_at=CASE WHEN $5='retryable-rejected' AND reminder_attempt<$6 AND status='pending'
                  AND $7<reminder_until THEN $7 ELSE NULL END
        WHERE owner_id=$1 AND pet_id=$2 AND id=$3 AND reminder_attempt=$4
          AND reminder_state='sending'`,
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
