ALTER TABLE care_schedules ADD COLUMN managed boolean NOT NULL DEFAULT false;
CREATE TABLE vaccinations (
 owner_id uuid NOT NULL, pet_id uuid NOT NULL, id uuid NOT NULL,
 name text NOT NULL, given_on date, time_zone text NOT NULL,
 next_at timestamptz, schedule_id uuid, avatar_version uuid,
 version integer NOT NULL DEFAULT 1,
 PRIMARY KEY (owner_id,pet_id,id),
 FOREIGN KEY (owner_id,pet_id) REFERENCES pets(owner_id,id) ON DELETE CASCADE,
 FOREIGN KEY (owner_id,pet_id,schedule_id) REFERENCES care_schedules(owner_id,pet_id,id),
 CHECK ((next_at IS NULL) = (schedule_id IS NULL))
);
CREATE INDEX vaccination_next ON vaccinations(owner_id,pet_id,next_at);
CREATE TRIGGER vaccination_photo_retired AFTER UPDATE OF avatar_version OR DELETE ON vaccinations
FOR EACH ROW EXECUTE FUNCTION enqueue_old_avatar();
