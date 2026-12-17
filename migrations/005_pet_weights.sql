CREATE TABLE pet_weights (
  owner_id uuid NOT NULL,
  pet_id uuid NOT NULL,
  id uuid NOT NULL,
  weight_grams integer NOT NULL CHECK (weight_grams > 0),
  measured_at timestamptz(3) NOT NULL,
  comment text CHECK (length(comment) <= 1000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (owner_id,pet_id,id),
  FOREIGN KEY (owner_id,pet_id) REFERENCES pets(owner_id,id) ON DELETE CASCADE
);
CREATE INDEX pet_weights_history ON pet_weights (owner_id,pet_id,measured_at DESC,id DESC);

-- Keep a snapshot on each occurrence, including after a schedule edit.
ALTER TABLE care_schedules ADD COLUMN measurement text
  CHECK (measurement IS NULL OR (measurement = 'weight' AND kind = 'care'));
ALTER TABLE care_occurrences ADD COLUMN measurement text
  CHECK (measurement IS NULL OR (measurement = 'weight' AND kind = 'care'));
