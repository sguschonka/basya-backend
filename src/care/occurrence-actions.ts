import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { ApiError } from "../application/api-error.js";
import type { CareAction, CareOutcome } from "./contracts.js";
import type { OccurrenceRow } from "./infrastructure/care-repository.js";
import * as actions from "./infrastructure/occurrence-action-repository.js";
import { daysVisibleAhead } from "./materialize.js";

const unavailable = () => new ApiError(409, "CARE_ACTION_UNAVAILABLE");
const conflict = () => new ApiError(409, "CARE_ACTION_CONFLICT");
const notFound = () => new ApiError(404, "CARE_NOT_FOUND");

function allowedKind(row: OccurrenceRow) {
  return row.kind !== "medication" && row.kind !== "vaccination";
}

export function actionView(row: OccurrenceRow, now: Date, readOnly = false) {
  const canEdit =
    !readOnly && allowedKind(row) && row.reminder_state !== "sending";
  return {
    revision: row.action_revision,
    canReschedule:
      canEdit && row.status === "pending" && row.scheduled_at > now,
    canSnooze:
      canEdit &&
      row.status === "pending" &&
      row.reminder_state === "pending" &&
      row.reminder_attempt === 0 &&
      row.reminder_at !== null &&
      row.reminder_until !== null &&
      Math.max(now.valueOf(), row.reminder_at.valueOf()) + 300000 <
        row.reminder_until.valueOf(),
    canUndo: canEdit && (row.status === "done" || row.status === "skipped"),
  };
}

function signature(action: CareAction): Buffer {
  const details =
    action.kind === "reschedule"
      ? [action.localDate, action.localTime]
      : action.kind === "snooze"
        ? [action.minutes]
        : action.kind === "record-outcome"
          ? [action.status]
          : [];
  return createHash("sha256")
    .update(JSON.stringify([action.kind, action.expectedRevision, ...details]))
    .digest();
}

function before(row: OccurrenceRow): actions.ChangedOccurrence {
  if (row.status === "cancelled") throw notFound();
  return {
    status: row.status,
    scheduledAt: row.scheduled_at,
    markedAt: row.marked_at,
    reminderState: row.reminder_state,
    reminderAt: row.reminder_at,
    reminderUntil: row.reminder_until,
    manuallyRescheduled: row.manually_rescheduled,
  };
}

function stopPlanned(change: actions.ChangedOccurrence) {
  if (change.reminderState === "pending") {
    change.reminderState = "stopped";
    change.reminderAt = null;
  }
}

async function apply(
  tx: PoolClient,
  key: actions.ActionKey,
  row: OccurrenceRow,
  now: Date,
  action: CareAction,
  expectedHash: Buffer,
  change: actions.ChangedOccurrence,
) {
  const revision = await actions.writeChange(tx, key, row, change);
  if (revision === undefined) throw conflict();
  await actions.appendHistory(
    tx,
    key,
    action,
    expectedHash,
    revision,
    now,
    row,
    change,
  );
  return { commandId: action.commandId, revision };
}

export async function changeOccurrence(
  tx: PoolClient,
  key: actions.ActionKey,
  row: OccurrenceRow,
  action: CareAction,
  now: Date,
) {
  const hash = signature(action);
  const prior = await actions.findAcknowledgment(tx, key, action.commandId);
  if (prior) {
    if (!prior.request_hash.equals(hash)) throw conflict();
    return { commandId: action.commandId, revision: prior.revision };
  }
  if (row.status === "cancelled") throw notFound();
  if (action.expectedRevision !== row.action_revision) throw conflict();
  if (!allowedKind(row)) throw unavailable();
  const view = actionView(row, now);
  const change = before(row);
  switch (action.kind) {
    case "record-outcome":
      if (row.status !== "pending" || row.scheduled_at > now)
        throw unavailable();
      change.status = action.status;
      change.markedAt = now;
      stopPlanned(change);
      break;
    case "undo-outcome":
      if (!view.canUndo) throw unavailable();
      change.status = "pending";
      change.markedAt = null;
      stopPlanned(change);
      break;
    case "snooze": {
      if (!view.canSnooze || !row.reminder_at || !row.reminder_until)
        throw unavailable();
      const target = new Date(
        Math.max(now.valueOf(), row.reminder_at.valueOf()) +
          action.minutes * 60000,
      );
      if (target >= row.reminder_until) throw unavailable();
      change.reminderAt = target;
      break;
    }
    case "reschedule": {
      if (!view.canReschedule) throw unavailable();
      const target = await actions.findRescheduleTarget(
        tx,
        key,
        row.schedule_id,
        action.localDate,
        action.localTime,
        row.time_zone,
        now,
        daysVisibleAhead,
      );
      if (!target || target.instant.valueOf() === row.scheduled_at.valueOf())
        throw unavailable();
      change.scheduledAt = target.instant;
      change.manuallyRescheduled = true;
      if (change.reminderState === "pending" && row.reminder_attempt === 0) {
        change.reminderAt = target.instant;
        change.reminderUntil = target.until;
      } else {
        stopPlanned(change);
      }
      break;
    }
  }
  return apply(tx, key, row, now, action, hash, change);
}

// Original clients have no command revision. An accepted ordinary mark is
// audited once; a delayed original request may never re-mark a reopened slot.
export async function recordLegacyOutcome(
  tx: PoolClient,
  key: actions.ActionKey,
  row: OccurrenceRow,
  now: Date,
  status: CareOutcome,
) {
  if (row.action_revision !== 0) throw conflict();
  const action: CareAction = {
    kind: "record-outcome",
    commandId: randomUUID(),
    expectedRevision: 0,
    status,
  };
  const change = { ...before(row), status, markedAt: now };
  stopPlanned(change);
  await apply(tx, key, row, now, action, signature(action), change);
}
