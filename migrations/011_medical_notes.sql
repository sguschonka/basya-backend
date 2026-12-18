SET LOCAL lock_timeout = '3s';

CREATE TABLE medical_notes (
  owner_id uuid NOT NULL,
  pet_id uuid NOT NULL,
  id uuid NOT NULL,
  occurred_on date NOT NULL CHECK (occurred_on BETWEEN DATE '2000-01-01' AND DATE '2100-12-31'),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 100),
  note text CHECK (length(note) BETWEEN 1 AND 2000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  avatar_version uuid,
  photo_revision bigint NOT NULL DEFAULT 0 CHECK (photo_revision >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (owner_id,pet_id,id),
  FOREIGN KEY (owner_id,pet_id) REFERENCES pets(owner_id,id) ON DELETE CASCADE
);
-- Only IDs are retained to reject delayed writes after an explicit deletion.
-- Full pet/account deletion removes these markers via the same owner-scoped FK.
CREATE TABLE medical_note_tombstones (
  owner_id uuid NOT NULL,
  pet_id uuid NOT NULL,
  id uuid NOT NULL,
  PRIMARY KEY (owner_id,pet_id,id),
  FOREIGN KEY (owner_id,pet_id) REFERENCES pets(owner_id,id) ON DELETE CASCADE
);
CREATE INDEX medical_notes_history ON medical_notes(owner_id,pet_id,occurred_on DESC,id DESC);
CREATE INDEX vaccinations_given_history ON vaccinations(owner_id,pet_id,given_on DESC,id DESC)
  WHERE given_on IS NOT NULL;
CREATE INDEX treatments_start_history ON treatments(owner_id,pet_id,starts_on DESC,id DESC);

CREATE TRIGGER medical_note_photo_retired AFTER UPDATE OF avatar_version OR DELETE ON medical_notes
FOR EACH ROW EXECUTE FUNCTION enqueue_old_avatar();
