CREATE TABLE treatments (
  owner_id uuid NOT NULL, pet_id uuid NOT NULL, id uuid NOT NULL,
  name text NOT NULL, time_zone text NOT NULL, starts_on date NOT NULL,
  ends_on date CHECK (ends_on >= starts_on), stopped_at timestamptz,
  PRIMARY KEY(owner_id,pet_id,id),
  FOREIGN KEY(owner_id,pet_id) REFERENCES pets(owner_id,id) ON DELETE CASCADE
);
CREATE TABLE treatment_medications (
  owner_id uuid NOT NULL,pet_id uuid NOT NULL,treatment_id uuid NOT NULL,
  position smallint NOT NULL, schedule_id uuid NOT NULL, dosage text NOT NULL,
  PRIMARY KEY(owner_id,pet_id,treatment_id,position),
  UNIQUE(owner_id,pet_id,schedule_id),
  FOREIGN KEY(owner_id,pet_id,treatment_id) REFERENCES treatments(owner_id,pet_id,id) ON DELETE CASCADE,
  FOREIGN KEY(owner_id,pet_id,schedule_id) REFERENCES care_schedules(owner_id,pet_id,id)
);
CREATE INDEX treatment_pending ON care_occurrences(owner_id,pet_id,schedule_id,scheduled_at)
WHERE kind='medication' AND status='pending';
