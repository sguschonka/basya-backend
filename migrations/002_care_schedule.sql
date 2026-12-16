CREATE TABLE care_schedules (
  owner_id uuid NOT NULL,
  pet_id uuid NOT NULL,
  id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 100),
  kind text NOT NULL CHECK (kind IN ('feeding','care','appointment','vaccination','medication')),
  time_zone text NOT NULL,
  starts_on date NOT NULL,
  ends_on date CHECK (ends_on >= starts_on),
  frequency text NOT NULL CHECK (frequency IN ('once','daily','weekly')),
  local_times time without time zone[] NOT NULL CHECK (cardinality(local_times) BETWEEN 1 AND 8),
  weekdays smallint[] NOT NULL CHECK (weekdays <@ ARRAY[1,2,3,4,5,6,7]::smallint[]),
  remind boolean NOT NULL,
  covered_until date,
  cancelled_at timestamptz,
  PRIMARY KEY (owner_id, pet_id, id),
  FOREIGN KEY (owner_id, pet_id) REFERENCES pets (owner_id, id) ON DELETE CASCADE,
  CHECK ((frequency = 'weekly') = (cardinality(weekdays) > 0)),
  CHECK (frequency <> 'once' OR (cardinality(local_times) = 1 AND (ends_on IS NULL OR ends_on = starts_on)))
);

CREATE INDEX care_schedules_extension ON care_schedules (covered_until, owner_id, pet_id, id)
  WHERE cancelled_at IS NULL;

CREATE TABLE care_occurrences (
  owner_id uuid NOT NULL,
  pet_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  schedule_id uuid NOT NULL,
  schedule_version integer NOT NULL CHECK (schedule_version > 0),
  title text NOT NULL,
  kind text NOT NULL,
  time_zone text NOT NULL,
  local_on date NOT NULL,
  local_time time without time zone NOT NULL,
  scheduled_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','skipped','cancelled')),
  marked_at timestamptz,
  reminder_state text CHECK (reminder_state IN ('pending','sending','sent','stopped')),
  reminder_at timestamptz,
  reminder_until timestamptz,
  reminder_attempt smallint NOT NULL DEFAULT 0 CHECK (reminder_attempt BETWEEN 0 AND 3),
  PRIMARY KEY (owner_id, pet_id, id),
  UNIQUE (owner_id, pet_id, schedule_id, schedule_version, local_on, local_time),
  FOREIGN KEY (owner_id, pet_id, schedule_id) REFERENCES care_schedules (owner_id, pet_id, id) ON DELETE CASCADE,
  CHECK ((status IN ('done','skipped')) = (marked_at IS NOT NULL)),
  CHECK (coalesce(reminder_state IN ('pending','sending'), false) = (reminder_at IS NOT NULL)),
  CHECK ((reminder_state IS NULL) = (reminder_until IS NULL))
);

CREATE INDEX care_occurrences_calendar ON care_occurrences (owner_id, pet_id, scheduled_at, id) WHERE status <> 'cancelled';
CREATE INDEX care_occurrences_due ON care_occurrences (reminder_at) WHERE reminder_state IN ('pending','sending');
