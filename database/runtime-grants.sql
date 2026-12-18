\set ON_ERROR_STOP on
-- psql -v runtime_role=...; run as the schema owner after migrations.
-- Use a fresh LOGIN role without memberships in database/DDL owner roles.
GRANT USAGE ON SCHEMA public TO :"runtime_role";
GRANT SELECT, INSERT, DELETE ON accounts TO :"runtime_role";
-- A tuple lock requires UPDATE on at least one column. No credential/identity changes.
GRANT UPDATE (created_at) ON accounts TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_rate_limits TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON pets TO :"runtime_role";
-- Archive is an UPDATE; permanent removal is the account foreign-key cascade.
REVOKE DELETE ON pets FROM :"runtime_role";
GRANT SELECT, INSERT, DELETE ON auth_sessions TO :"runtime_role";
GRANT UPDATE (delete_nonce_hash, delete_nonce_expires_at) ON auth_sessions TO :"runtime_role";

GRANT SELECT, INSERT, UPDATE ON care_schedules, care_occurrences TO :"runtime_role";

GRANT SELECT, INSERT ON care_push_subscriptions TO :"runtime_role";
GRANT UPDATE (version,endpoint,p256dh,auth_secret,session_hash,enabled_at,
  endpoint_expires_at,revoked_at) ON care_push_subscriptions TO :"runtime_role";

GRANT SELECT, INSERT ON care_occurrence_actions TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON pet_weights TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON avatar_cleanup TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON vaccinations TO :"runtime_role";
GRANT SELECT, DELETE ON medical_notes TO :"runtime_role";
GRANT INSERT (owner_id,pet_id,id,occurred_on,title,note) ON medical_notes TO :"runtime_role";
GRANT UPDATE (title,occurred_on,note,version,avatar_version,photo_revision,updated_at) ON medical_notes TO :"runtime_role";
GRANT SELECT, INSERT ON medical_note_tombstones TO :"runtime_role";
GRANT SELECT, INSERT ON treatments,treatment_medications TO :"runtime_role";
GRANT UPDATE (stopped_at) ON treatments TO :"runtime_role";
