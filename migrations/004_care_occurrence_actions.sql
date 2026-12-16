SET LOCAL lock_timeout = '3s';

ALTER TABLE care_occurrences
  ADD COLUMN action_revision integer NOT NULL DEFAULT 0 CHECK (action_revision >= 0),
  ADD COLUMN manually_rescheduled boolean NOT NULL DEFAULT false,
  ADD COLUMN reminder_retry_blocked boolean NOT NULL DEFAULT false;

CREATE TABLE care_occurrence_actions (
  owner_id uuid NOT NULL,
  pet_id uuid NOT NULL,
  occurrence_id uuid NOT NULL,
  command_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
  kind text NOT NULL CHECK (kind IN ('reschedule','snooze','undo-outcome','record-outcome')),
  happened_at timestamptz NOT NULL,
  previous_status text NOT NULL CHECK (previous_status IN ('pending','done','skipped')),
  status text NOT NULL CHECK (status IN ('pending','done','skipped')),
  previous_scheduled_at timestamptz NOT NULL,
  scheduled_at timestamptz NOT NULL,
  previous_marked_at timestamptz,
  marked_at timestamptz,
  previous_reminder_at timestamptz,
  reminder_at timestamptz,
  PRIMARY KEY (owner_id, pet_id, occurrence_id, command_id),
  UNIQUE (owner_id, pet_id, occurrence_id, revision),
  FOREIGN KEY (owner_id, pet_id, occurrence_id) REFERENCES care_occurrences (owner_id, pet_id, id) ON DELETE CASCADE
);
