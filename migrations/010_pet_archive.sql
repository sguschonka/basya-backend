-- Additive. Apply with the archive-aware runtime and refresh its grants before admission.
SET LOCAL lock_timeout = '3s';

ALTER TABLE pets ADD COLUMN archived_at timestamptz;
