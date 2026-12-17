-- Reserve the cleanup job before writing either object. An attached pair
-- has no job until replacement, explicit removal or a cascading delete.
CREATE TABLE avatar_cleanup (
  version uuid PRIMARY KEY,
  due_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '1 hour'
);
CREATE INDEX avatar_cleanup_due ON avatar_cleanup (due_at);
ALTER TABLE pets ADD COLUMN avatar_version uuid;
CREATE FUNCTION enqueue_old_avatar() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.avatar_version IS NOT NULL AND
     (TG_OP = 'DELETE' OR OLD.avatar_version IS DISTINCT FROM NEW.avatar_version) THEN
    INSERT INTO avatar_cleanup(version,due_at)
    VALUES (OLD.avatar_version,clock_timestamp() + interval '2 minutes')
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER pet_avatar_retired AFTER UPDATE OF avatar_version OR DELETE ON pets
FOR EACH ROW EXECUTE FUNCTION enqueue_old_avatar();
