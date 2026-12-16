CREATE TABLE care_push_subscriptions (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  endpoint_fingerprint bytea NOT NULL UNIQUE CHECK (octet_length(endpoint_fingerprint)=32),
  endpoint text CHECK (char_length(endpoint) BETWEEN 9 AND 2046),
  p256dh text CHECK (p256dh ~ '^B[A-Za-z0-9_-]{86}$'),
  auth_secret text CHECK (auth_secret ~ '^[A-Za-z0-9_-]{22}$'),
  session_hash bytea CHECK (octet_length(session_hash)=32),
  enabled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  endpoint_expires_at timestamptz,
  revoked_at timestamptz,
  UNIQUE (owner_id,id),
  CHECK (
    (revoked_at IS NULL AND num_nonnulls(endpoint,p256dh,auth_secret,session_hash)=4)
    OR (revoked_at IS NOT NULL AND num_nonnulls(endpoint,p256dh,auth_secret,session_hash)=0)
  )
);

CREATE UNIQUE INDEX care_push_one_enabled_device ON care_push_subscriptions(owner_id)
  WHERE revoked_at IS NULL;
CREATE INDEX care_push_active_session ON care_push_subscriptions(session_hash)
  WHERE revoked_at IS NULL;

-- Keep the exact destination of a started or retryable attempt. New opt-ins
-- cannot inherit either a prior attempt or an already due reminder.
ALTER TABLE care_occurrences
  ADD COLUMN push_subscription_id uuid,
  ADD COLUMN push_subscription_version integer CHECK (push_subscription_version>0),
  ADD CONSTRAINT care_push_attempt_has_reference CHECK (
    (push_subscription_id IS NULL) = (push_subscription_version IS NULL)
  ),
  ADD CONSTRAINT care_push_attempt_owner_fk FOREIGN KEY (owner_id,push_subscription_id)
    REFERENCES care_push_subscriptions(owner_id,id) DEFERRABLE INITIALLY DEFERRED;

-- Direct API logout and the existing expired-session janitor both seal a
-- bound installation. Do not revoke an installation authorized by a different session.
CREATE FUNCTION redact_care_push_after_session_loss() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  UPDATE public.care_push_subscriptions
    SET revoked_at=clock_timestamp(), endpoint=NULL, p256dh=NULL, auth_secret=NULL,
        session_hash=NULL, endpoint_expires_at=NULL
    WHERE session_hash=OLD.token_hash AND revoked_at IS NULL;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION redact_care_push_after_session_loss() FROM PUBLIC;
CREATE TRIGGER auth_sessions_redact_care_push
  AFTER DELETE ON auth_sessions
  FOR EACH ROW EXECUTE FUNCTION redact_care_push_after_session_loss();
