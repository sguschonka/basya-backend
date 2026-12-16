CREATE TABLE accounts (
  id uuid PRIMARY KEY,
  email text NOT NULL CHECK (length(email) BETWEEN 3 AND 254 AND lower(email) = email),
  auth_method text NOT NULL,
  password_hash text,
  google_subject text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    (auth_method = 'password' AND password_hash IS NOT NULL AND google_subject IS NULL)
    OR (auth_method = 'google' AND password_hash IS NULL AND google_subject IS NOT NULL)
  )
);

-- Password identifiers and Google subjects are separate namespaces. A Google
-- account's email is descriptive metadata, never a credential or merge key.
CREATE UNIQUE INDEX accounts_password_email_unique ON accounts (email)
  WHERE auth_method = 'password';

CREATE TABLE auth_sessions (
  token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  account_id uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  delete_nonce_hash bytea CHECK (octet_length(delete_nonce_hash) = 32),
  delete_nonce_expires_at timestamptz,
  CHECK ((delete_nonce_hash IS NULL) = (delete_nonce_expires_at IS NULL))
);
CREATE INDEX auth_sessions_account ON auth_sessions (account_id);
CREATE INDEX auth_sessions_expiry ON auth_sessions (expires_at);

CREATE TABLE auth_rate_limits (
  bucket_key bytea PRIMARY KEY CHECK (octet_length(bucket_key) = 32),
  hits integer NOT NULL CHECK (hits > 0),
  expires_at timestamptz NOT NULL
);
CREATE INDEX auth_rate_limits_expiry ON auth_rate_limits (expires_at);

CREATE TABLE pets (
  owner_id uuid NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  species text NOT NULL CHECK (species IN ('cat','dog','other')),
  birth_date date,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (owner_id, id)
);
